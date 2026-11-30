const fs = require("fs");
const { promises: fsPromises } = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { pipeline } = require("stream");
const debugLogger = require("./debugLogger");

const USER_AGENT = "PrivateTranscribe/1.0";
const PROGRESS_THROTTLE_MS = 100;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT = 60000;
const DEFAULT_MAX_RETRIES = 3;
const MAX_BACKOFF_MS = 30000;
// Temp files older than this are considered abandoned and eligible for deletion.
const STALE_TMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const HASH_CHUNK_BYTES = 1024 * 1024;

const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

/**
 * Loopback and link-local hosts, where plain HTTP carries no meaningful
 * interception risk (local model servers, developer fixtures).
 */
function isLocalHost(hostname) {
  const h = String(hostname || "")
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0.0.0.0") return true;
  // Full-match only: a prefix test would also accept "127.0.0.1.evil.example",
  // which resolves to an attacker-controlled host.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * Downloaded artifacts are executed as native code (whisper-server,
 * llama-server, sherpa-onnx, key listeners), so they must arrive over a
 * channel that cannot be rewritten in transit. Plain HTTP is refused for
 * remote hosts, including via redirect — an https:// URL that redirects to
 * http:// would otherwise be fetched in the clear and run.
 *
 * @param {string} urlString
 * @throws {Error} tagged isHttpError so the retry loop treats it as fatal
 */
function assertSecureDownloadUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw Object.assign(new Error(`Invalid download URL: ${urlString}`), { isHttpError: true });
  }

  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && isLocalHost(parsed.hostname)) return parsed;

  throw Object.assign(
    new Error(
      `Refusing insecure download URL (${parsed.protocol}//${parsed.host}): HTTPS required`
    ),
    { isHttpError: true }
  );
}

function isRetryable(error) {
  if (error.isAbort || error.isHttpError) return false;
  return RETRYABLE_CODES.has(error.code);
}

function backoffDelay(attempt) {
  return Math.min(1000 * Math.pow(2, attempt), MAX_BACKOFF_MS);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveRedirects(url, timeout) {
  return new Promise((resolve, reject) => {
    let redirectCount = 0;

    const follow = (currentUrl) => {
      if (redirectCount > MAX_REDIRECTS) {
        reject(Object.assign(new Error("Too many redirects"), { isHttpError: true }));
        return;
      }

      let parsed;
      try {
        parsed = assertSecureDownloadUrl(currentUrl);
      } catch (err) {
        reject(err);
        return;
      }
      const client = parsed.protocol === "https:" ? https : http;
      const req = client.request({
        method: "HEAD",
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        timeout,
        headers: { "User-Agent": USER_AGENT },
      });

      req.on("response", (res) => {
        res.resume();
        if (
          res.statusCode === 301 ||
          res.statusCode === 302 ||
          res.statusCode === 303 ||
          res.statusCode === 307 ||
          res.statusCode === 308
        ) {
          const location = res.headers.location;
          if (!location) {
            reject(
              Object.assign(new Error("Redirect without location header"), { isHttpError: true })
            );
            return;
          }
          redirectCount++;
          follow(new URL(location, currentUrl).toString());
          return;
        }
        // The size lets a resume tell a finished .tmp from a broken one when
        // the host answers its range with 416 and no size of its own.
        const contentLength =
          res.statusCode === 200 ? parseInt(res.headers["content-length"], 10) || 0 : 0;
        resolve({ finalUrl: currentUrl, statusCode: res.statusCode, contentLength });
      });

      req.on("error", reject);
      req.on("timeout", () => {
        req.destroy();
        reject(Object.assign(new Error("Timeout resolving redirects"), { code: "ETIMEDOUT" }));
      });

      req.end();
    };

    follow(url);
  });
}

function cancelledError() {
  return Object.assign(new Error("Download cancelled"), { isAbort: true });
}

/**
 * resolveRedirects with the body download's retry rules: a dropped
 * connection or timeout is tried again after the same backoff, up to
 * maxRetries times, while an HTTP error or a cancel ends it at once.
 */
async function resolveRedirectsWithRetry(url, { timeout, maxRetries, signal }) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw cancelledError();
    try {
      return await resolveRedirects(url, timeout);
    } catch (error) {
      if (!isRetryable(error) || attempt >= maxRetries) throw error;
      const delay = backoffDelay(attempt);
      debugLogger.warn("Resolving the download address failed, retrying", {
        attempt: attempt + 1,
        delay,
        error: error.message,
        code: error.code,
      });
      await sleep(delay);
    }
  }
}

function downloadAttempt(url, tempPath, { timeout, onProgress, signal, startOffset, knownSize }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledError());
      return;
    }

    const headers = { "User-Agent": USER_AGENT };
    if (startOffset > 0) {
      headers["Range"] = `bytes=${startOffset}-`;
    }

    let parsedUrl;
    try {
      parsedUrl = assertSecureDownloadUrl(url);
    } catch (err) {
      reject(err);
      return;
    }

    const client = parsedUrl.protocol === "https:" ? https : http;

    // The .tmp is opened only once the server answers 200 or 206, and the attempt
    // settles only after that file has closed. fs.createWriteStream opens (and
    // with "w" creates) the file asynchronously, so a stream opened earlier
    // could recreate an empty .tmp after downloadFile had deleted it.
    let activeFile = null;
    let downloadedSize = startOffset;
    let totalSize = 0;
    let lastProgressUpdate = 0;
    let request = null;
    let settled = false;

    const settle = (error, result) => {
      if (settled) return;
      settled = true;
      if (signal) signal.onAbort = null;
      if (error && request) {
        request.destroy();
        request = null;
      }
      const done = () => (error ? reject(error) : resolve(result));
      if (!activeFile || activeFile.closed) {
        done();
        return;
      }
      activeFile.once("close", done);
      if (error) activeFile.destroy();
    };

    if (signal) {
      signal.onAbort = () => settle(cancelledError());
    }

    request = client.get(url, { headers, timeout }, (response) => {
      if (signal?.aborted) {
        settle(cancelledError());
        return;
      }

      const statusCode = response.statusCode;

      if (statusCode === 206) {
        const contentRange = response.headers["content-range"];
        if (contentRange) {
          const match = contentRange.match(/\/(\d+)$/);
          if (match) totalSize = parseInt(match[1], 10);
        }
        if (!totalSize) {
          const contentLength = parseInt(response.headers["content-length"], 10) || 0;
          totalSize = startOffset + contentLength;
        }
      } else if (statusCode === 200) {
        // A 200 to a Range request means the server ignored the range: restart from byte 0.
        downloadedSize = 0;
        totalSize = parseInt(response.headers["content-length"], 10) || 0;
      } else if (statusCode === 416 && startOffset > 0) {
        // The range starts at or past the end of the file. A .tmp exactly
        // the file's size already holds every byte: a cancel or a quit while
        // it was being checked kept it. Any other size is restarted from 0.
        response.resume();
        const match = String(response.headers["content-range"] || "").match(/\/(\d+)$/);
        const fileSize = match ? parseInt(match[1], 10) : knownSize;
        if (fileSize > 0 && fileSize === startOffset) {
          if (onProgress) onProgress(startOffset, fileSize);
          settle(null, { downloadedSize: startOffset, totalSize: fileSize });
        } else {
          settle(
            Object.assign(new Error(`HTTP ${statusCode}`), {
              isHttpError: true,
              statusCode,
              restartFromZero: true,
            })
          );
        }
        return;
      } else {
        settle(Object.assign(new Error(`HTTP ${statusCode}`), { isHttpError: true, statusCode }));
        return;
      }

      activeFile = fs.createWriteStream(tempPath, { flags: statusCode === 206 ? "a" : "w" });

      response.on("data", (chunk) => {
        if (signal?.aborted) {
          settle(cancelledError());
          return;
        }
        downloadedSize += chunk.length;
        emitProgress();
      });

      pipeline(response, activeFile, (err) => {
        if (!err) {
          settle(null, { downloadedSize, totalSize });
        } else {
          settle(signal?.aborted ? cancelledError() : err);
        }
      });
    });

    request.on("error", (err) => {
      settle(signal?.aborted ? cancelledError() : err);
    });

    request.on("timeout", () => {
      settle(Object.assign(new Error("Socket timeout"), { code: "ETIMEDOUT" }));
    });

    function emitProgress() {
      if (!onProgress || totalSize <= 0) return;
      const now = Date.now();
      if (now - lastProgressUpdate >= PROGRESS_THROTTLE_MS || downloadedSize >= totalSize) {
        lastProgressUpdate = now;
        onProgress(downloadedSize, totalSize);
      }
    }
  });
}

/**
 * Delete `.tmp` files in `dir` that have not been modified for longer than
 * STALE_TMP_MAX_AGE_MS.  Silently skips any entry it cannot stat or remove.
 */
async function cleanStaleTmpFiles(dir) {
  let entries;
  try {
    entries = await fsPromises.readdir(dir);
  } catch {
    return; // Directory doesn't exist yet — nothing to clean.
  }

  const now = Date.now();
  await Promise.all(
    entries
      .filter((name) => name.endsWith(".tmp"))
      .map(async (name) => {
        const filePath = path.join(dir, name);
        try {
          const stat = await fsPromises.stat(filePath);
          if (now - stat.mtimeMs > STALE_TMP_MAX_AGE_MS) {
            await fsPromises.unlink(filePath);
            debugLogger.info("Deleted stale temp file", { filePath });
          }
        } catch {
          // Ignore — file may have been removed by a concurrent process.
        }
      })
  );
}

function normalizeSha256(value) {
  const sha256 = String(value ?? "").toLowerCase();
  if (!SHA256_HEX_PATTERN.test(sha256)) {
    throw new Error(`Invalid pinned SHA-256: ${value}`);
  }
  return sha256;
}

/**
 * Check a finished file against its pinned SHA-256. The file is streamed
 * through the hash, never read whole: models run to tens of GB. On a mismatch
 * the file is deleted and the error carries code CHECKSUM_MISMATCH.
 *
 * @param {string} filePath
 * @param {string} expectedSha256 64 hex characters
 * @param {{ signal?: { aborted: boolean } }} [options]
 * @returns {Promise<string>} the verified digest
 */
async function verifySha256(filePath, expectedSha256, { signal } = {}) {
  const expected = normalizeSha256(expectedSha256);
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: HASH_CHUNK_BYTES })) {
    if (signal?.aborted) {
      throw Object.assign(new Error("Download cancelled"), { isAbort: true });
    }
    hash.update(chunk);
  }

  const actual = hash.digest("hex");
  if (actual === expected) return actual;

  await fsPromises.unlink(filePath).catch(() => {});
  debugLogger.warn("Download failed its SHA-256 check", { filePath, expected, actual });
  throw Object.assign(new Error("Downloaded file does not match its pinned SHA-256 checksum"), {
    code: "CHECKSUM_MISMATCH",
    expectedSha256: expected,
    actualSha256: actual,
  });
}

async function downloadFile(url, destPath, options = {}) {
  const {
    onProgress,
    timeout = DEFAULT_TIMEOUT,
    maxRetries = DEFAULT_MAX_RETRIES,
    signal,
    sha256,
  } = options;
  // Validated up front so a malformed pin fails before gigabytes are fetched.
  const expectedSha256 = sha256 ? normalizeSha256(sha256) : null;

  const tempPath = `${destPath}.tmp`;

  // Sweep the destination directory for abandoned temp files before starting.
  await cleanStaleTmpFiles(path.dirname(destPath));

  debugLogger.info("Download starting", { url: url.substring(0, 80), destPath });

  let startOffset = 0;
  try {
    const stats = await fsPromises.stat(tempPath);
    if (stats.size > 0) {
      startOffset = stats.size;
      debugLogger.info("Resuming download", { startOffset });
    }
  } catch {
    // No existing temp file
  }

  const { finalUrl, contentLength } = await resolveRedirectsWithRetry(url, {
    timeout,
    maxRetries,
    signal,
  });

  let lastError = null;
  let restartedFromZero = false;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw Object.assign(new Error("Download cancelled"), { isAbort: true });
    }

    if (attempt > 0) {
      const delay = backoffDelay(attempt - 1);
      debugLogger.info("Retrying download", { attempt, delay, startOffset });
      await sleep(delay);

      // Update startOffset from temp file in case partial data was written
      try {
        const stats = await fsPromises.stat(tempPath);
        if (stats.size > 0) startOffset = stats.size;
      } catch {
        startOffset = 0;
      }
    }

    try {
      await downloadAttempt(finalUrl, tempPath, {
        timeout,
        onProgress,
        signal,
        startOffset,
        knownSize: contentLength,
      });

      // Hash only the finished file (resumed parts included), and move it into
      // place only when it matches; a mismatch is fatal and deletes the .tmp.
      if (expectedSha256) {
        await verifySha256(tempPath, expectedSha256, { signal });
      }

      // Atomic move to final path
      try {
        await fsPromises.rename(tempPath, destPath);
      } catch (renameError) {
        if (renameError.code === "EXDEV") {
          await fsPromises.copyFile(tempPath, destPath);
          await fsPromises.unlink(tempPath).catch(() => {});
        } else {
          throw renameError;
        }
      }

      debugLogger.info("Download complete", { destPath, sha256Verified: Boolean(expectedSha256) });
      return destPath;
    } catch (error) {
      lastError = error;

      if (error.isAbort) {
        // Preserve partial .tmp so the next attempt can resume from this offset
        debugLogger.info("Download cancelled — partial file preserved for resume", { tempPath });
        throw error;
      }

      if (error.restartFromZero && !restartedFromZero) {
        // Once, and without spending a retry: the next attempt fetches the
        // whole file into a fresh .tmp.
        restartedFromZero = true;
        debugLogger.warn("Partial download does not fit the file - starting over", {
          tempPath,
          startOffset,
        });
        await fsPromises.unlink(tempPath).catch(() => {});
        startOffset = 0;
        attempt -= 1;
        continue;
      }

      if (!isRetryable(error)) {
        await fsPromises.unlink(tempPath).catch(() => {});
        throw error;
      }

      if (attempt >= maxRetries) {
        // Keep partial network downloads so the next user-initiated attempt can resume.
        debugLogger.warn("Download retries exhausted - partial file preserved for resume", {
          tempPath,
          error: error.message,
          code: error.code,
        });
        throw error;
      }

      debugLogger.warn("Download attempt failed", {
        attempt: attempt + 1,
        error: error.message,
        code: error.code,
      });
    }
  }

  await fsPromises.unlink(tempPath).catch(() => {});
  throw lastError;
}

function createDownloadSignal() {
  const signal = { aborted: false, onAbort: null };
  return {
    signal,
    abort() {
      signal.aborted = true;
      if (typeof signal.onAbort === "function") {
        signal.onAbort();
      }
    },
  };
}

module.exports = {
  downloadFile,
  createDownloadSignal,
  cleanStaleTmpFiles,
  isRetryable,
  assertSecureDownloadUrl,
  verifySha256,
};
