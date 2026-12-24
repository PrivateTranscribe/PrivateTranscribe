const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const net = require("net");
const path = require("path");
const http = require("http");
const debugLogger = require("./debugLogger");
const { killProcess } = require("../utils/process");
const { getSafeTempDir } = require("./safeTempDir");
const { clampTimerDelay } = require("./timerDelay");

const PORT_RANGE_START = 8200;
const PORT_RANGE_END = 8220;
const STARTUP_TIMEOUT_MS = 60000;
const HEALTH_CHECK_INTERVAL_MS = 5000;
const HEALTH_CHECK_TIMEOUT_MS = 2000;
const STARTUP_POLL_INTERVAL_MS = 500;
const HEALTH_CHECK_FAILURE_THRESHOLD = 3;
const DEFAULT_IDLE_TIMEOUT_MINUTES = 10;
const DEFAULT_INFERENCE_TIMEOUT_MS = 300000;
const MAX_ERROR_DETAIL_CHARS = 500;
// Every start, warm-up and cleanup alike, uses this one context window. It
// holds the longest dictation the 4,096-token output cap in
// localReasoningBridge.js lets finish, the same again as output, and the prompt
// with Smart Context. The models' trained window of 128K tokens would reserve
// its whole key-value cache up front, about 18 GiB for Qwen3 8B against 2.25
// GiB here (computed from the model shapes, not measured).
const CONTEXT_SIZE = 16384;
// Endpoints name the model by this alias rather than by its file, whose path
// sits under the Windows user's profile.
const MODEL_ALIAS = "privatetranscribe-local";

const stripLeadingThinkingBlock = (text) => {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("<think>")) return trimmed;

  const closingTagIndex = trimmed.indexOf("</think>", "<think>".length);
  if (closingTagIndex === -1) {
    throw new Error("Local reasoning returned an unfinished thinking block");
  }

  return trimmed.slice(closingTagIndex + "</think>".length).trim();
};

const extractCompletionText = (response) => {
  const choice = response?.choices?.[0];
  if (choice?.finish_reason === "length") {
    throw new Error("Local reasoning reached its output or context limit before finishing");
  }
  return stripLeadingThinkingBlock(choice?.message?.content || "");
};

const buildInferenceRequestBody = (messages, options = {}) => ({
  messages,
  temperature: options.temperature ?? 0.7,
  max_tokens: options.max_tokens ?? 512,
  stream: false,
  ...(options.responseFormat ? { response_format: options.responseFormat } : {}),
  ...(options.disableThinking ? { chat_template_kwargs: { enable_thinking: false } } : {}),
});

class LlamaServerManager {
  constructor() {
    this.process = null;
    this.port = null;
    this.ready = false;
    this.modelPath = null;
    this.contextSize = null;
    this.apiKey = null;
    this.startupPromise = null;
    this.startupModelPath = null; // the model that startupPromise loads
    this.healthCheckInterval = null;
    this.healthCheckFailures = 0;
    this.cachedServerBinaryPath = null;
    this.lastUsedTime = null;
    this.idleCheckTimeout = null;
    this.idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MINUTES * 60 * 1000;
    this.stoppedDueToIdle = false;
    this.activeInferences = 0;
  }

  getServerBinaryPath() {
    if (this.cachedServerBinaryPath) return this.cachedServerBinaryPath;

    const platform = process.platform;
    const arch = process.arch;
    const platformArch = `${platform}-${arch}`;
    const binaryName =
      platform === "win32" ? `llama-server-${platformArch}.exe` : `llama-server-${platformArch}`;
    const genericName = platform === "win32" ? "llama-server.exe" : "llama-server";

    const candidates = [];

    // Production: check resourcesPath
    if (process.resourcesPath) {
      candidates.push(
        path.join(process.resourcesPath, "bin", binaryName),
        path.join(process.resourcesPath, "bin", genericName)
      );
    }

    // Development: check relative to this file
    candidates.push(
      path.join(__dirname, "..", "..", "resources", "bin", binaryName),
      path.join(__dirname, "..", "..", "resources", "bin", genericName)
    );

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        try {
          fs.statSync(candidate);
          this.cachedServerBinaryPath = candidate;
          return candidate;
        } catch {
          // Can't access binary
        }
      }
    }

    return null;
  }

  isAvailable() {
    return this.getServerBinaryPath() !== null;
  }

  async findAvailablePort() {
    for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port++) {
      if (await this.isPortAvailable(port)) return port;
    }
    throw new Error(`No available ports in range ${PORT_RANGE_START}-${PORT_RANGE_END}`);
  }

  isPortAvailable(port) {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once("error", () => resolve(false));
      server.once("listening", () => {
        server.close();
        resolve(true);
      });
      server.listen(port, "127.0.0.1");
    });
  }

  async start(modelPath, options = {}) {
    // Only a load of the same model is shared. Another one waits its turn, so
    // nobody gets text from a model they did not ask for.
    const loading = this.startupPromise;
    if (loading && this.startupModelPath === modelPath) return loading;

    if (!loading && this.ready && this.modelPath === modelPath) {
      // Whoever asks for the model is about to use it. Without this, the idle
      // check could unload it between a recording's start and its cleanup.
      this.lastUsedTime = Date.now();
      return;
    }

    // The slot is taken before anything is awaited, so a second caller that
    // arrives meanwhile shares this start instead of launching its own server.
    this.startupModelPath = modelPath;
    const startup = (async () => {
      if (loading) await loading.catch(() => {});
      if (this.process) {
        await this.stop();
      }
      await this._doStart(modelPath, options);
    })();
    this.startupPromise = startup;
    try {
      await startup;
    } finally {
      // A start for another model can have taken the slot since.
      if (this.startupPromise === startup) this.startupPromise = null;
    }
  }

  async _doStart(modelPath, options = {}) {
    const serverBinary = this.getServerBinaryPath();
    if (!serverBinary) throw new Error("llama-server binary not found");
    if (!fs.existsSync(modelPath)) throw new Error(`Model file not found: ${modelPath}`);

    this.port = await this.findAvailablePort();
    this.modelPath = modelPath;
    this.contextSize = CONTEXT_SIZE;
    // A fresh key per start keeps every other program, web pages included, out of
    // the server. It travels in the environment, so neither the command line nor
    // the args logged below ever carry it.
    this.apiKey = crypto.randomBytes(32).toString("hex");

    const args = [
      "--model",
      modelPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(this.port),
      "--ctx-size",
      String(this.contextSize),
      "--threads",
      String(options.threads || 4),
      "--alias",
      MODEL_ALIAS,
      // The app needs neither the slots endpoint, which shows the prompts being
      // processed, nor the browser chat page.
      "--no-slots",
      "--no-webui",
    ];

    // Add GPU layers if specified
    if (options.gpuLayers) {
      args.push("--n-gpu-layers", String(options.gpuLayers));
    }

    debugLogger.debug("Starting llama-server", { port: this.port, modelPath, args });

    // Set library path for dynamic library loading
    const binDir = path.dirname(serverBinary);
    const env = { ...process.env, LLAMA_API_KEY: this.apiKey };

    if (process.platform === "darwin") {
      // macOS: Set DYLD_LIBRARY_PATH to find .dylib files
      env.DYLD_LIBRARY_PATH = binDir + (env.DYLD_LIBRARY_PATH ? `:${env.DYLD_LIBRARY_PATH}` : "");
    } else if (process.platform === "linux") {
      // Linux: Set LD_LIBRARY_PATH to find .so files
      env.LD_LIBRARY_PATH = binDir + (env.LD_LIBRARY_PATH ? `:${env.LD_LIBRARY_PATH}` : "");
    }

    this.process = this._spawnServer(serverBinary, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      cwd: getSafeTempDir(),
      env,
    });

    let stderrBuffer = "";
    let exitCode = null;
    // stop() gives up on a process that does not close within five seconds,
    // so this one can still be alive when the next server has taken its place.
    // Its late events must not touch state that describes that next server.
    const child = this.process;

    this.process.stdout.on("data", (data) => {
      debugLogger.debug("llama-server stdout", { data: data.toString().trim() });
    });

    this.process.stderr.on("data", (data) => {
      stderrBuffer += data.toString();
      debugLogger.debug("llama-server stderr", { data: data.toString().trim() });
    });

    this.process.on("error", (error) => {
      debugLogger.error("llama-server process error", { error: error.message });
      if (this.process === child) this.ready = false;
    });

    this.process.on("close", (code) => {
      exitCode = code;
      debugLogger.debug("llama-server process exited", { code });
      if (this.process !== child) return;
      this.ready = false;
      this.process = null;
      this.stopHealthCheck();
    });

    try {
      await this.waitForReady(() => ({ stderr: stderrBuffer, exitCode }));
    } catch (error) {
      // A server that never answered stays alive, not ready and with no idle
      // timer, holding its model in memory until the next start or quit.
      if (this.process === child) await this.stop();
      throw error;
    }
    this.startHealthCheck();
    this.stoppedDueToIdle = false;
    this.lastUsedTime = Date.now();
    this._scheduleIdleCheck();

    debugLogger.info("llama-server started successfully", {
      port: this.port,
      model: path.basename(modelPath),
    });
  }

  _spawnServer(serverBinary, args, options) {
    return spawn(serverBinary, args, options);
  }

  _authHeaders() {
    return { Authorization: `Bearer ${this.apiKey}` };
  }

  async waitForReady(getProcessInfo) {
    const startTime = Date.now();
    let pollCount = 0;

    while (Date.now() - startTime < STARTUP_TIMEOUT_MS) {
      if (!this.process || this.process.killed) {
        const info = getProcessInfo ? getProcessInfo() : {};
        const stderr = info.stderr ? info.stderr.trim().slice(0, 500) : "";
        const details = stderr || (info.exitCode !== null ? `exit code: ${info.exitCode}` : "");
        throw new Error(`llama-server process died during startup${details ? `: ${details}` : ""}`);
      }

      pollCount++;
      if (await this.checkHealth()) {
        this.ready = true;
        debugLogger.debug("llama-server ready", {
          startupTimeMs: Date.now() - startTime,
          pollCount,
        });
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_INTERVAL_MS));
    }

    throw new Error(`llama-server failed to start within ${STARTUP_TIMEOUT_MS}ms`);
  }

  checkHealth() {
    return new Promise((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: "/health",
          method: "GET",
          headers: this._authHeaders(),
          timeout: HEALTH_CHECK_TIMEOUT_MS,
        },
        (res) => {
          resolve(res.statusCode === 200);
          res.resume();
        }
      );

      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
      req.end();
    });
  }

  setIdleTimeoutMs(ms) {
    this.idleTimeoutMs = ms;
    // Reschedule with new timeout if server is running
    if (this.ready && this.process) {
      this._scheduleIdleCheck();
    }
  }

  _scheduleIdleCheck() {
    if (this.idleCheckTimeout) {
      clearTimeout(this.idleCheckTimeout);
      this.idleCheckTimeout = null;
    }

    if (!this.idleTimeoutMs || this.idleTimeoutMs <= 0) return;

    const elapsed = this.lastUsedTime ? Date.now() - this.lastUsedTime : 0;
    // A longer wait is cut to one Node can keep; the check then schedules the rest.
    const remaining = clampTimerDelay(this.idleTimeoutMs - elapsed);

    this.idleCheckTimeout = setTimeout(() => {
      this.checkIdleAndStop().catch((err) => {
        debugLogger.error("llama-server idle check error", { error: err.message });
      });
    }, remaining);
  }

  async checkIdleAndStop() {
    if (!this.ready || !this.process) return;
    if (!this.idleTimeoutMs || this.idleTimeoutMs <= 0) return;

    // A request that is still being answered is use, however long ago the
    // last answer came back. Stopping now would fail that request.
    if (this.activeInferences > 0) {
      this.lastUsedTime = Date.now();
      this._scheduleIdleCheck();
      return;
    }

    const elapsed = this.lastUsedTime ? Date.now() - this.lastUsedTime : Infinity;
    if (elapsed < this.idleTimeoutMs) {
      // Not idle yet - reschedule for the remaining window
      this._scheduleIdleCheck();
      return;
    }

    debugLogger.info("llama-server idle timeout reached - stopping server", {
      idleMinutes: Math.round(elapsed / 60000),
    });
    this.stoppedDueToIdle = true;
    await this.stop();
  }

  startHealthCheck() {
    this.stopHealthCheck();
    this.healthCheckFailures = 0;
    this.healthCheckInterval = setInterval(async () => {
      try {
        if (!this.process) {
          this.stopHealthCheck();
          return;
        }
        if (await this.checkHealth()) {
          this.healthCheckFailures = 0;
        } else {
          this.healthCheckFailures++;
          if (this.healthCheckFailures >= HEALTH_CHECK_FAILURE_THRESHOLD) {
            debugLogger.warn("llama-server health check failed", {
              consecutiveFailures: this.healthCheckFailures,
            });
            this.ready = false;
          }
        }
      } catch (err) {
        debugLogger.error("Health check error", { error: err.message });
      }
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  stopHealthCheck() {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  async inference(messages, options = {}) {
    if (!this.ready || !this.process) {
      throw new Error("llama-server is not running");
    }

    const body = JSON.stringify(buildInferenceRequestBody(messages, options));
    const timeoutMs =
      Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : DEFAULT_INFERENCE_TIMEOUT_MS;

    this.activeInferences += 1;
    try {
      return await this._postInference(body, timeoutMs, options.signal);
    } finally {
      this.activeInferences = Math.max(0, this.activeInferences - 1);
    }
  }

  _postInference(body, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("llama-server request cancelled"));
        return;
      }
      const startTime = Date.now();

      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: {
            ...this._authHeaders(),
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
          timeout: timeoutMs,
        },
        (res) => {
          // Decode the body as one stream. Turning each read into text on its
          // own breaks a letter such as "ø" whose bytes span two reads.
          res.setEncoding("utf8");
          let data = "";
          res.on("data", (chunk) => {
            data += chunk;
          });
          res.on("end", () => {
            debugLogger.debug("llama-server inference completed", {
              statusCode: res.statusCode,
              elapsed: Date.now() - startTime,
            });

            if (res.statusCode !== 200) {
              const errorDetail = data.slice(0, MAX_ERROR_DETAIL_CHARS);
              reject(new Error(`llama-server returned status ${res.statusCode}: ${errorDetail}`));
              return;
            }

            try {
              const response = JSON.parse(data);
              // Extract text from OpenAI-compatible response
              const text = extractCompletionText(response);
              this.lastUsedTime = Date.now();
              this._scheduleIdleCheck();
              resolve(text);
            } catch (e) {
              reject(new Error(`Failed to parse llama-server response: ${e.message}`));
            }
          });
        }
      );

      req.on("error", (error) => {
        reject(new Error(`llama-server request failed: ${error.message}`));
      });
      req.on("timeout", () => {
        req.destroy();
        reject(new Error(`llama-server request timed out after ${timeoutMs} ms`));
      });
      // The caller gave up on this answer. Dropping the connection is how
      // llama-server learns that nobody is waiting for it.
      signal?.addEventListener(
        "abort",
        () => {
          reject(new Error("llama-server request cancelled"));
          req.destroy();
        },
        { once: true }
      );

      req.write(body);
      req.end();
    });
  }

  async stop() {
    this.stopHealthCheck();

    if (this.idleCheckTimeout) {
      clearTimeout(this.idleCheckTimeout);
      this.idleCheckTimeout = null;
    }

    if (!this.process) {
      this.ready = false;
      this.apiKey = null;
      return;
    }

    debugLogger.debug("Stopping llama-server");

    try {
      killProcess(this.process, "SIGTERM");

      await new Promise((resolve) => {
        const timeout = setTimeout(() => {
          if (this.process) {
            killProcess(this.process, "SIGKILL");
          }
          resolve();
        }, 5000);

        if (this.process) {
          this.process.once("close", () => {
            clearTimeout(timeout);
            resolve();
          });
        } else {
          clearTimeout(timeout);
          resolve();
        }
      });
    } catch (error) {
      debugLogger.error("Error stopping llama-server", { error: error.message });
    }

    this.process = null;
    this.ready = false;
    this.port = null;
    this.modelPath = null;
    this.contextSize = null;
    this.apiKey = null;
  }

  getStatus() {
    return {
      available: this.isAvailable(),
      running: this.ready && this.process !== null,
      port: this.port,
      modelPath: this.modelPath,
      contextSize: this.contextSize,
      modelName: this.modelPath ? path.basename(this.modelPath, ".gguf") : null,
      idleTimeoutMinutes: this.idleTimeoutMs > 0 ? this.idleTimeoutMs / 60000 : 0,
      lastUsedTime: this.lastUsedTime,
    };
  }
}

module.exports = LlamaServerManager;
module.exports.extractCompletionText = extractCompletionText;
module.exports.buildInferenceRequestBody = buildInferenceRequestBody;
module.exports.CONTEXT_SIZE = CONTEXT_SIZE;
