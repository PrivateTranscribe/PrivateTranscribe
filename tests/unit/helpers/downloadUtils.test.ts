/**
 * Tests for downloadUtils helpers
 * @module tests/unit/helpers/downloadUtils
 *
 * Strategy:
 *  - Pure helper functions (isRetryable, backoffDelay) are inlined and tested directly.
 *  - Integration tests spin up a real local HTTP server and use a temp directory
 *    to verify file-system behavior (partial preservation, resume, atomic rename).
 *    debugLogger is mocked so we don't pull in the Electron dependency.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// ── Mock Electron-dependent logger ────────────────────────────────────────────
vi.mock("../../../src/helpers/debugLogger", () => ({
  default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));

// ── Inline pure helpers (mirroring downloadUtils.js internals) ────────────────

const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

function isRetryable(error: { isAbort?: boolean; isHttpError?: boolean; code?: string }) {
  if (error.isAbort || error.isHttpError) return false;
  return RETRYABLE_CODES.has(error.code ?? "");
}

const MAX_BACKOFF_MS = 30000;
function backoffDelay(attempt: number) {
  return Math.min(1000 * Math.pow(2, attempt), MAX_BACKOFF_MS);
}

// ── Unit tests for pure helpers ───────────────────────────────────────────────

describe("isRetryable", () => {
  it("is false for abort errors", () => {
    expect(isRetryable({ isAbort: true, code: "ECONNRESET" })).toBe(false);
  });

  it("is false for HTTP errors", () => {
    expect(isRetryable({ isHttpError: true, code: "ECONNRESET" })).toBe(false);
  });

  it("is true for all retryable network codes", () => {
    for (const code of RETRYABLE_CODES) {
      expect(isRetryable({ code })).toBe(true);
    }
  });

  it("is false for unknown error codes", () => {
    expect(isRetryable({ code: "ENOENT" })).toBe(false);
    expect(isRetryable({ code: "EACCES" })).toBe(false);
    expect(isRetryable({})).toBe(false);
  });
});

describe("backoffDelay", () => {
  it("starts at 1 s on attempt 0", () => {
    expect(backoffDelay(0)).toBe(1000);
  });

  it("doubles each attempt", () => {
    expect(backoffDelay(1)).toBe(2000);
    expect(backoffDelay(2)).toBe(4000);
    expect(backoffDelay(3)).toBe(8000);
  });

  it("caps at MAX_BACKOFF_MS", () => {
    expect(backoffDelay(10)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(100)).toBe(MAX_BACKOFF_MS);
  });
});

// ── Integration tests (real HTTP server + real fs in a temp dir) ──────────────

describe("downloadFile integration", () => {
  let server: http.Server;
  let tmpDir: string;

  // We reload the module fresh in each test so vi.mock takes effect
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let downloadFile: (...args: any[]) => Promise<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let createDownloadSignal: () => { signal: any; abort: () => void };

  beforeEach(() => {
    vi.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("../../../src/helpers/downloadUtils");
    downloadFile = mod.downloadFile;
    createDownloadSignal = mod.createDownloadSignal;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-dl-test-"));
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Start a local HTTP server; returns the assigned port. */
  function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
  ): Promise<number> {
    server = http.createServer(handler);
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        resolve(addr.port);
      });
    });
  }

  it("downloads a complete file and atomically renames .tmp → dest", async () => {
    const content = "hello world";
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-length": String(content.length) });
      res.end(content);
    });

    const destPath = path.join(tmpDir, "model.bin");
    await downloadFile(`http://127.0.0.1:${port}/file`, destPath);

    expect(fs.readFileSync(destPath, "utf8")).toBe(content);
    expect(fs.existsSync(destPath + ".tmp")).toBe(false);
  });

  it("preserves .tmp on user abort so the next attempt can resume", async () => {
    // Pre-seed a partial .tmp simulating a previous interrupted download.
    const content = Buffer.alloc(200, 0x61);

    // Server must be running so resolveRedirects (HEAD) succeeds.
    // We pre-abort the signal so the download loop throws isAbort immediately
    // without issuing the GET, cleanly testing just the file-handling path.
    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-length": String(content.length) });
      res.end(content);
    });

    const destPath = path.join(tmpDir, "model.bin");
    const tmpPath = destPath + ".tmp";
    fs.writeFileSync(tmpPath, content.slice(0, 100)); // partial progress

    const { signal, abort } = createDownloadSignal();
    abort(); // pre-abort so the download throws isAbort without writing

    await expect(
      downloadFile(`http://127.0.0.1:${port}/file`, destPath, { signal, maxRetries: 0 })
    ).rejects.toMatchObject({ isAbort: true });

    // Key assertion: partial file must still exist for resume
    expect(fs.existsSync(tmpPath)).toBe(true);
    expect(fs.statSync(tmpPath).size).toBe(100);
  });

  it("resumes from existing .tmp when server supports Range", async () => {
    const content = Buffer.alloc(200, 0x62); // 200 × 'b'
    const firstHalf = content.slice(0, 100);

    // Pre-seed the .tmp as if a previous download was interrupted
    const destPath = path.join(tmpDir, "model.bin");
    const tmpPath = destPath + ".tmp";
    fs.writeFileSync(tmpPath, firstHalf);

    const rangeRequests: string[] = [];

    const port = await startServer((req, res) => {
      const rangeHeader = req.headers["range"];
      if (rangeHeader) {
        rangeRequests.push(rangeHeader);
        const match = rangeHeader.match(/bytes=(\d+)-/);
        const offset = match ? parseInt(match[1], 10) : 0;
        const slice = content.slice(offset);
        res.writeHead(206, {
          "content-range": `bytes ${offset}-${content.length - 1}/${content.length}`,
          "content-length": String(slice.length),
        });
        res.end(slice);
      } else {
        res.writeHead(200, { "content-length": String(content.length) });
        res.end(content);
      }
    });

    await downloadFile(`http://127.0.0.1:${port}/file`, destPath);

    // A Range header should have been sent (resume, not fresh start)
    expect(rangeRequests.length).toBe(1);
    expect(rangeRequests[0]).toBe("bytes=100-");

    // Final file must be the full content
    expect(fs.readFileSync(destPath)).toEqual(content);
    expect(fs.existsSync(tmpPath)).toBe(false);
  });

  it("deletes .tmp when a non-retryable HTTP error occurs", async () => {
    const port = await startServer((_req, res) => {
      res.writeHead(404);
      res.end("Not Found");
    });

    const destPath = path.join(tmpDir, "model.bin");
    const tmpPath = destPath + ".tmp";

    await expect(
      downloadFile(`http://127.0.0.1:${port}/file`, destPath, { maxRetries: 0 })
    ).rejects.toMatchObject({ isHttpError: true });

    expect(fs.existsSync(tmpPath)).toBe(false);
  });

  it("leaves no .tmp after an HTTP error even when the file open is slow", async () => {
    // fs.createWriteStream opens the file asynchronously. Delay every open so a
    // stream created before the response would create the .tmp only after
    // downloadFile had already deleted it (the 0.21.1 release-check flake).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nodeFs = require("fs");
    const realOpen = nodeFs.open;
    const pendingOpens: Promise<void>[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const openSpy = vi.spyOn(nodeFs, "open").mockImplementation((...args: any[]) => {
      const callback = args.pop();
      pendingOpens.push(
        new Promise<void>((resolve) => {
          setTimeout(() => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            realOpen(...args, (...result: any[]) => {
              callback(...result);
              resolve();
            });
          }, 100);
        })
      );
    });

    try {
      const port = await startServer((_req, res) => {
        res.writeHead(404);
        res.end("Not Found");
      });

      const destPath = path.join(tmpDir, "model.bin");
      const tmpPath = destPath + ".tmp";

      await expect(
        downloadFile(`http://127.0.0.1:${port}/file`, destPath, { maxRetries: 0 })
      ).rejects.toMatchObject({ isHttpError: true });
      await Promise.all(pendingOpens);

      expect(fs.existsSync(tmpPath)).toBe(false);
    } finally {
      openSpy.mockRestore();
    }
  });

  it("keeps the partial .tmp when the connection drops mid-download", async () => {
    const content = Buffer.alloc(200, 0x63);
    const destPath = path.join(tmpDir, "model.bin");
    const tmpPath = destPath + ".tmp";
    fs.writeFileSync(tmpPath, content.subarray(0, 100));

    const port = await startServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": String(content.length) });
        res.end();
        return;
      }
      res.writeHead(206, {
        "content-range": `bytes 100-199/${content.length}`,
        "content-length": "100",
      });
      res.write(content.subarray(100, 150));
      setTimeout(() => res.socket?.destroy(), 100);
    });

    await expect(
      downloadFile(`http://127.0.0.1:${port}/file`, destPath, { maxRetries: 0 })
    ).rejects.toBeTruthy();

    // The resumed bytes were appended and the file was closed before the error surfaced.
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.statSync(tmpPath).size).toBe(150);
  });

  it("restarts the .tmp when the server answers a Range request with 200", async () => {
    const content = Buffer.alloc(200, 0x64);
    const destPath = path.join(tmpDir, "model.bin");
    const tmpPath = destPath + ".tmp";
    fs.writeFileSync(tmpPath, Buffer.alloc(100, 0x78));

    const port = await startServer((_req, res) => {
      res.writeHead(200, { "content-length": String(content.length) });
      res.end(content);
    });

    await downloadFile(`http://127.0.0.1:${port}/file`, destPath);

    expect(fs.readFileSync(destPath)).toEqual(content);
    expect(fs.existsSync(tmpPath)).toBe(false);
  });

  // The first request asks the host where the file lives. One dropped
  // connection there failed the whole download, though the body is retried.
  it("retries a dropped connection while it asks where the file lives", async () => {
    const content = "a model file";
    let heads = 0;
    const port = await startServer((req, res) => {
      if (req.method === "HEAD" && ++heads === 1) {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-length": String(content.length) });
      res.end(req.method === "HEAD" ? undefined : content);
    });

    const destPath = path.join(tmpDir, "model.bin");
    await downloadFile(`http://127.0.0.1:${port}/file`, destPath, { maxRetries: 1 });

    expect(heads).toBe(2);
    expect(fs.readFileSync(destPath, "utf8")).toBe(content);
  });

  it("gives up asking where the file lives after the retries run out", async () => {
    let heads = 0;
    const port = await startServer((req) => {
      heads++;
      req.socket.destroy();
    });

    const destPath = path.join(tmpDir, "model.bin");
    await expect(
      downloadFile(`http://127.0.0.1:${port}/file`, destPath, { maxRetries: 1 })
    ).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(heads).toBe(2);
  });
});

// ── cleanStaleTmpFiles tests ──────────────────────────────────────────────────

describe("cleanStaleTmpFiles", () => {
  let tmpDir: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let cleanStaleTmpFiles: (dir: string) => Promise<void>;

  const STALE_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days — mirrors the constant

  beforeEach(() => {
    vi.resetModules();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("../../../src/helpers/downloadUtils");
    cleanStaleTmpFiles = mod.cleanStaleTmpFiles;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-stale-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeFile(name: string, content = "x") {
    const p = path.join(tmpDir, name);
    fs.writeFileSync(p, content);
    return p;
  }

  function setMtime(filePath: string, ageMs: number) {
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(filePath, t, t);
  }

  it("deletes .tmp files older than the retention window", async () => {
    const stalePath = writeFile("old.tmp");
    setMtime(stalePath, STALE_AGE_MS + 1000); // just over the threshold

    await cleanStaleTmpFiles(tmpDir);

    expect(fs.existsSync(stalePath)).toBe(false);
  });

  it("preserves .tmp files within the retention window", async () => {
    const freshPath = writeFile("new.tmp");
    setMtime(freshPath, STALE_AGE_MS - 60_000); // 1 minute under threshold

    await cleanStaleTmpFiles(tmpDir);

    expect(fs.existsSync(freshPath)).toBe(true);
  });

  it("does not touch non-.tmp files regardless of age", async () => {
    const binPath = writeFile("model.bin");
    setMtime(binPath, STALE_AGE_MS + 1000);

    await cleanStaleTmpFiles(tmpDir);

    expect(fs.existsSync(binPath)).toBe(true);
  });

  it("handles multiple files, removing only stale .tmp entries", async () => {
    const stale1 = writeFile("a.tmp");
    const stale2 = writeFile("b.tmp");
    const fresh = writeFile("c.tmp");
    const other = writeFile("d.bin");

    setMtime(stale1, STALE_AGE_MS + 1000);
    setMtime(stale2, STALE_AGE_MS + 86_400_000); // 8 days old
    setMtime(fresh, 60_000); // 1 minute old
    setMtime(other, STALE_AGE_MS + 1000);

    await cleanStaleTmpFiles(tmpDir);

    expect(fs.existsSync(stale1)).toBe(false);
    expect(fs.existsSync(stale2)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });

  it("resolves without error when the directory does not exist", async () => {
    await expect(cleanStaleTmpFiles(path.join(tmpDir, "nonexistent"))).resolves.toBeUndefined();
  });
});
