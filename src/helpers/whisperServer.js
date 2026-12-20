const { spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const path = require("path");
const http = require("http");
const FormData = require("form-data");
const crypto = require("crypto");
const debugLogger = require("./debugLogger");
const { killProcess } = require("../utils/process");
const { getSafeTempDir } = require("./safeTempDir");
const { clampTimerDelay } = require("./timerDelay");
const { planAnsiArgvPaths } = require("./ansiArgvPaths");
const { convertToWav } = require("./ffmpegUtils");
const {
  getTrailingSilenceFilters,
  parseWavPcmInfo,
  createPcm16WavBuffer,
  splitWavIntoChunks,
  planSpeechPieces,
} = require("./wavPcm");
const {
  resolveLockableLanguage,
  resolveAllowedLanguage,
  normalizeAllowedLanguages,
  isKnownWhisperLanguage,
} = require("./whisperLanguage");
const GpuBinaryManager = require("./gpuBinaryManager");
const { resolveWhisperThreads } = require("./cpuThreads");
const { cleanDictationTail } = require("./dictationTail");

const gpuBinaryManager = new GpuBinaryManager();
// Error code for a CUDA engine that was not started because of its signature.
const ENGINE_NOT_TRUSTED = "ENGINE_NOT_TRUSTED";

/**
 * Reads the backend whisper-server says it loaded, rather than guessing from
 * the binary's filename.
 *
 * The filename only records which build was launched, and that is not the same
 * question. A CPU-named build picks up a CUDA backend if the runtime libraries
 * happen to sit beside it, and a CUDA-named build falls back to the CPU when
 * the driver refuses it, having started successfully. Both report a compute
 * mode that never ran.
 *
 * Returns null when the output says nothing either way, so the caller can keep
 * its own answer instead of being handed a guess dressed up as an observation.
 */
function detectServerBackend(output) {
  if (!output) return null;

  // "whisper_backend_init_gpu: using CUDA0 backend" is the server's own verdict
  // and outranks everything else it prints.
  const chosen = output.match(/whisper_backend_init_gpu:\s*using\s+(\S+)\s+backend/i);
  if (chosen) return /^cuda/i.test(chosen[1]) ? "cuda" : "cpu";

  // Otherwise fall back to where it says it put the weights.
  const weights = output.match(/whisper_model_load:\s+(\S+)\s+total size/i);
  if (weights) return /^cuda/i.test(weights[1]) ? "cuda" : "cpu";

  return null;
}

// whisper.cpp prints its backend lines within the first few hundred bytes of
// startup, so this only has to be generous, not large.
const BACKEND_SCAN_LIMIT = 32 * 1024;

const PORT_RANGE_START = 8178;
const PORT_RANGE_END = 8199;
// Cold starts must cover reading a multi-GB model from disk and uploading it
// to VRAM — first loads of ~20s were observed on an RTX 5070 laptop (slow
// disk, antivirus scan, GPU waking from low-power state), leaving too little
// margin at 30s. Crashes and spawn errors are detected immediately by the
// exit checks inside waitForReady, so this timeout only bounds a server that
// is alive but still loading; a timeout here is treated as a recoverable
// CUDA failure and triggers CPU fallback.
const STARTUP_TIMEOUT_MS = 60000;
// Backoff before automatically retrying the CUDA binary after a startup
// failure. Transient failures (e.g. an NVIDIA driver update in progress)
// resolve within minutes, so retry quickly at first, then back off.
const CUDA_RETRY_BACKOFF_MS = [60 * 1000, 5 * 60 * 1000, 30 * 60 * 1000];
const HEALTH_CHECK_INTERVAL_MS = 5000;
const HEALTH_CHECK_TIMEOUT_MS = 2000;
// While a server that is busy transcribing does not answer its health check,
// start() probes it again at this pause, and for no longer than the limit. A
// server silent for that long is treated as hung and restarted.
const BUSY_SERVER_RECHECK_MS = 1000;
const BUSY_SERVER_WAIT_LIMIT_MS = 30000;
// Error code for a start refused because a file transcription holds the server.
const WHISPER_BUSY_WITH_FILE = "WHISPER_BUSY_WITH_FILE";
// Error code for a start ended by stop({ cancelStartup: true }), as on quit.
const WHISPER_START_CANCELLED = "WHISPER_START_CANCELLED";
const DEFAULT_INPUT_EXTENSION = ".webm";
const WINDOWS_STATUS_DLL_NOT_FOUND = 3221225781;
const WINDOWS_STATUS_DLL_NOT_FOUND_SIGNED = -1073741515;
const WHISPER_LONG_AUDIO_THRESHOLD_SECONDS = 20 * 60;
const WHISPER_DICTATION_THRESHOLD_SECONDS = 90;
const WHISPER_CHUNK_SECONDS = 60;
// Whisper's training window. File transcription packs detected speech into
// pieces of at most this length; see planSpeechPieces.
const WHISPER_SPEECH_PIECE_SECONDS = 30;
const WHISPER_REQUEST_MIN_TIMEOUT_MS = 10 * 60 * 1000;
const WHISPER_REQUEST_MS_PER_AUDIO_SECOND = 3000;
const WHISPER_REQUEST_MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const PROCESS_STARTUP_BUFFER_MAX_CHARS = 64 * 1024;
const ALLOWED_INPUT_EXTENSIONS = new Set([
  ".wav",
  ".mp3",
  ".m4a",
  ".ogg",
  ".flac",
  ".webm",
  ".mp4",
  ".m4v",
  ".mov",
  ".mkv",
  ".avi",
]);

function getTranscriptionAudioFilters(options = {}) {
  const filters = [];
  if (options.noiseReduction) filters.push("afftdn=nf=-25");
  return filters;
}

function resolveTempInputExtension(inputFileName) {
  if (!inputFileName || typeof inputFileName !== "string") {
    return DEFAULT_INPUT_EXTENSION;
  }

  const ext = path.extname(inputFileName).toLowerCase();
  if (ALLOWED_INPUT_EXTENSIONS.has(ext)) {
    return ext;
  }

  return DEFAULT_INPUT_EXTENSION;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function appendBoundedText(buffer, text, maxChars = PROCESS_STARTUP_BUFFER_MAX_CHARS) {
  const next = `${buffer}${text}`;
  return next.length > maxChars ? next.slice(-maxChars) : next;
}

function getWhisperRequestTimeoutMs(durationSeconds) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return WHISPER_REQUEST_MIN_TIMEOUT_MS;
  }

  return clamp(
    Math.ceil(durationSeconds * WHISPER_REQUEST_MS_PER_AUDIO_SECOND),
    WHISPER_REQUEST_MIN_TIMEOUT_MS,
    WHISPER_REQUEST_MAX_TIMEOUT_MS
  );
}

function stripSpeakerTurnTokens(text) {
  return typeof text === "string"
    ? text
        .replace(/\[\s*SPEAKER_TURN\s*\]/gi, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

function offsetVerboseJsonSegments(result, offsetSeconds) {
  if (!result) {
    return result;
  }
  const cleanedText = stripSpeakerTurnTokens(result.text || "");
  if (!Array.isArray(result.segments)) {
    return cleanedText ? { ...result, text: cleanedText } : result;
  }
  const timestampOffset = Number.isFinite(offsetSeconds) ? offsetSeconds : 0;
  return {
    ...result,
    text: cleanedText,
    segments: result.segments.map((segment) => ({
      ...segment,
      start: typeof segment.start === "number" ? segment.start + timestampOffset : segment.start,
      end: typeof segment.end === "number" ? segment.end + timestampOffset : segment.end,
      text: segment.text,
      ...(Array.isArray(segment.words)
        ? {
            words: segment.words.map((word) => ({
              ...word,
              start:
                typeof word.start === "number" && word.start >= 0
                  ? word.start + timestampOffset
                  : word.start,
              end:
                typeof word.end === "number" && word.end >= 0
                  ? word.end + timestampOffset
                  : word.end,
            })),
          }
        : {}),
    })),
  };
}

function mergeVerboseJsonResults(results) {
  const segments = results.flatMap((result) =>
    Array.isArray(result?.segments) ? result.segments : []
  );
  const text = results
    .map((result) => stripSpeakerTurnTokens(result?.text || ""))
    .filter(Boolean)
    .join(" ");
  return { ...results[0], text, segments, chunks: results.length };
}

/**
 * The error every cancelled transcription rejects with.
 *
 * Carries a flag rather than relying on the message, so the IPC layer can tell
 * "the user pressed Cancel" apart from "the engine failed" without matching
 * text — the difference between a calm idle state and a red error banner.
 */
function createCancelledError() {
  const error = new Error("Transcription cancelled");
  error.cancelled = true;
  error.code = "TRANSCRIPTION_CANCELLED";
  return error;
}

function isCancelledError(error) {
  return error?.cancelled === true || error?.code === "TRANSCRIPTION_CANCELLED";
}

function throwIfStartCancelled(isCancelled) {
  if (!isCancelled()) return;
  throw Object.assign(new Error("whisper-server was stopped while it was starting"), {
    code: WHISPER_START_CANCELLED,
  });
}

// The request path is the server's only lock, so it is masked in anything that
// leaves this process: logs, diagnostics and error messages.
function maskRequestPath(text, requestPath) {
  return requestPath ? String(text).split(requestPath).join("[REDACTED]") : String(text);
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw createCancelledError();
}

/**
 * Refuse a language whisper.cpp does not know, before it reaches the wire.
 *
 * whisper-server does not answer an unknown code with an error — it dies on the
 * request (audit F3), taking the warm server and the next queued request with
 * it. The check costs a set lookup; not doing it costs the process.
 */
function assertKnownWhisperLanguage(language) {
  if (!language || language === "auto") return;
  if (isKnownWhisperLanguage(language)) return;
  const error = new Error(
    `"${language}" is not a language this transcription engine knows. Pick a language from the list, or use Auto-detect.`
  );
  error.code = "UNKNOWN_TRANSCRIPTION_LANGUAGE";
  throw error;
}

// Stop whisper-server after a period of inactivity to free GPU/CPU memory
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

// How many /inference requests to keep in the diagnostic tail. A chunked file
// transcription issues one per chunk, so this holds a whole run plus context.
const INFERENCE_REQUEST_LOG_LIMIT = 20;

class WhisperServerManager {
  constructor() {
    this.process = null;
    this.port = null;
    this.requestPathPrefix = null;
    this.ready = false;
    this.modelPath = null;
    this.loadedModelPath = null;
    this.startupPromise = null;
    this.healthCheckInterval = null;
    this.cachedServerBinaryPath = null;
    this.activeServerBinaryPath = null;
    // The backend the running server reported at startup, or null when it said
    // nothing we could read. Never inferred from the binary's name.
    this.observedBackend = null;
    this.cachedFFmpegPath = null;
    this.canConvert = false;

    // When true, always use the CPU binary even if the CUDA binary is present.
    this.forceCpu = process.env.WHISPER_FORCE_CPU === "true";
    // 0 means "let cpuThreads decide from this machine's topology". A non-zero
    // value is the user's explicit override from Settings.
    this.threadSetting = Number.parseInt(process.env.WHISPER_THREADS, 10) || 0;
    this.cudaDisabledForSession = false;
    this._cudaDisabledAt = null;
    this._cudaFailureCount = 0;
    this._lastCudaStartupFailure = null;
    // Set when Windows refused to launch the engine (Smart App Control or
    // antivirus), or when the engine failed its signature check. Unlike a driver
    // update neither clears on its own, so it suppresses the retry schedule
    // instead of re-failing forever. Installing the engine again clears it.
    this._cudaBlockedByPolicy = false;
    // Optional listener invoked when the GPU→CPU fallback engages or recovers,
    // so the UI can tell the user instead of degrading silently.
    this.onEngineFallbackChanged = null;
    // Set once the user was told the GPU engine runs on the CPU, so the notice
    // shows once per app session rather than at every restart of the engine.
    this._gpuEngineOnCpuNoticeSent = false;

    // What the engine was actually told, recorded at the moment it was told.
    //
    // Two separate records because whisper-server takes its instructions in two
    // places: the command line it was launched with, and the multipart body of
    // each /inference request. Language in particular travels on the request,
    // not the command line — so neither record alone answers "what language did
    // this decode run in". Both are captured verbatim rather than re-derived,
    // so a diagnostic can never echo back what a caller believed it asked for.
    this.lastSpawn = null;
    this.recentInferenceRequests = [];

    // Idle timeout tracking (for automatic GPU memory cleanup)
    this.lastUsedTime = 0;
    this.idleCheckTimeout = null;
    this.stoppedDueToIdle = false;

    // Configurable idle timeout (ms). Set to 0 to disable auto-stop.
    this.idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;

    this.activeTranscriptions = 0;
    // File runs in progress, from before their model starts loading until
    // their last piece (beginFileRun/endFileRun). A dictation that needs
    // another model is refused meanwhile, since the restart would kill them.
    this.activeFileTranscriptions = 0;
    // A settings change arrived while a transcription was in flight; the
    // restart it needs happens on the first start after that work.
    this.restartPendingForSettings = false;
    // Counts stop({ cancelStartup: true }) calls. A start that sees it change
    // gives up instead of spawning, or falling back to the CPU engine, after
    // the app has stopped its servers to quit.
    this.startupCancels = 0;
    this.startupCancelsAtClaim = 0;
    this.stdoutCapture = null;
    this.printRealtimeEnabled = false;
  }

  getFFmpegPath() {
    if (this.cachedFFmpegPath) return this.cachedFFmpegPath;

    try {
      let ffmpegPath = require("ffmpeg-static");
      ffmpegPath = path.normalize(ffmpegPath);

      if (process.platform === "win32" && !ffmpegPath.endsWith(".exe")) {
        ffmpegPath += ".exe";
      }

      // Try unpacked ASAR path first (production builds unpack ffmpeg-static)
      const unpackedPath = ffmpegPath.includes("app.asar")
        ? ffmpegPath.replace(/app\.asar([/\\])/, "app.asar.unpacked$1")
        : null;

      if (unpackedPath && fs.existsSync(unpackedPath)) {
        // Ensure executable permissions on non-Windows
        if (process.platform !== "win32") {
          try {
            fs.accessSync(unpackedPath, fs.constants.X_OK);
          } catch {
            try {
              fs.chmodSync(unpackedPath, 0o755);
            } catch (chmodErr) {
              debugLogger.warn("Failed to chmod FFmpeg", { error: chmodErr.message });
            }
          }
        }
        this.cachedFFmpegPath = unpackedPath;
        return unpackedPath;
      }

      // Try original path (development or if not in ASAR)
      if (fs.existsSync(ffmpegPath)) {
        if (process.platform !== "win32") {
          try {
            fs.accessSync(ffmpegPath, fs.constants.X_OK);
          } catch {
            // Not executable, fall through to system candidates
            debugLogger.debug("FFmpeg exists but not executable", { ffmpegPath });
            throw new Error("Not executable");
          }
        }
        this.cachedFFmpegPath = ffmpegPath;
        return ffmpegPath;
      }
    } catch (err) {
      debugLogger.debug("Bundled FFmpeg not available", { error: err.message });
    }

    // Try system FFmpeg locations
    const systemCandidates =
      process.platform === "darwin"
        ? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]
        : process.platform === "win32"
          ? ["C:\\ffmpeg\\bin\\ffmpeg.exe"]
          : ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"];

    for (const candidate of systemCandidates) {
      if (fs.existsSync(candidate)) {
        this.cachedFFmpegPath = candidate;
        return candidate;
      }
    }

    const pathEnv = process.env.PATH || "";
    const pathSep = process.platform === "win32" ? ";" : ":";
    const pathDirs = pathEnv.split(pathSep).map((entry) => entry.replace(/^"|"$/g, ""));
    const pathBinary = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

    for (const dir of pathDirs) {
      if (!dir) continue;
      const candidate = path.join(dir, pathBinary);
      if (!fs.existsSync(candidate)) continue;
      if (process.platform !== "win32") {
        try {
          fs.accessSync(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      this.cachedFFmpegPath = candidate;
      return candidate;
    }

    debugLogger.debug("FFmpeg not found");
    return null;
  }

  /**
   * Update whether to force CPU mode. Clears the binary path cache and stops
   * any running server so the next transcription starts with the correct binary.
   */
  /**
   * Build the whisper-server command line.
   *
   * Extracted from start() so the flags can be asserted directly in tests -
   * the engine-mode flags in particular are the kind that fail silently, by
   * producing a working server that quietly used the wrong backend.
   */
  buildServerArgs(modelPath, options = {}) {
    // Refuse outright rather than build a command line for an unlocked server.
    if (!this.requestPathPrefix) {
      throw new Error("whisper-server cannot start without a request path");
    }

    const args = ["--model", modelPath, "--host", "127.0.0.1", "--port", String(this.port)];

    // Reduce repetition hallucinations: lower entropy threshold triggers
    // temperature fallback sooner when the decoder enters a loop, and
    // suppress-nst filters out non-speech tokens that often seed loops.
    // --no-fallback was tested but had no effect on repeated-word clips -
    // the slowness is in the first decode pass, not temperature fallback retries.
    args.push("--entropy-thold", "2.0");
    args.push("--suppress-nst");

    // CPU mode has to mean "no GPU backend", not merely "a different binary".
    // ggml loads every ggml-*.dll it finds beside the server executable, so a
    // stray CUDA or Vulkan backend sitting in that directory gets picked up and
    // used even though the user asked for CPU. --no-gpu covers every backend,
    // which also keeps this correct once a Vulkan engine exists.
    if (this.forceCpu) args.push("--no-gpu");

    // Always explicit. whisper.cpp's own default is min(4, cores), which left
    // every user on 4 threads no matter what hardware they had.
    args.push("--threads", String(options.threads || resolveWhisperThreads(this.threadSetting)));
    if (options.printRealtime) {
      args.push("--print-realtime");
      args.push("--tinydiarize");
    }
    // whisper.cpp defaults to English in some server builds when language is omitted.
    // Pass auto explicitly so multilingual/local-file transcription really auto-detects.
    args.push(
      "--language",
      options.language && options.language !== "auto" ? options.language : "auto"
    );

    // whisper-server has no password option, so every route sits under a random
    // prefix only this app knows. It goes last: a rejected flag stops parsing,
    // and the usage text printed then shows every value already read.
    args.push("--request-path", this.requestPathPrefix);

    return args;
  }

  /**
   * Stop the server so a changed startup setting takes effect on its next
   * start. A stop kills whatever the server is transcribing, so while work is
   * in flight the stop is left to the first start() after it. A caller that
   * skips start() for a warm server checks restartPendingForSettings first.
   */
  async _stopForSettingsChange() {
    if (this.process && this.activeTranscriptions > 0) {
      this.restartPendingForSettings = true;
      debugLogger.info("WhisperServer: settings change waits for the running transcription");
      return;
    }
    await this.stop();
  }

  /**
   * Change the CPU thread count. Unlike most tuning this is a server startup
   * argument, so an already-running server has to be stopped; it restarts with
   * the new count on the next transcription.
   *
   * @param {number} value `0` for auto, or an explicit thread count.
   */
  async setThreads(value) {
    const next = Number.parseInt(value, 10) || 0;
    if (this.threadSetting === next) return;

    this.threadSetting = next;
    await this._stopForSettingsChange();
    debugLogger.info("WhisperServer: thread count changed", {
      setting: next === 0 ? "auto" : next,
      resolved: resolveWhisperThreads(next),
    });
  }

  async setForceCpu(value) {
    const activeBinaryIsWrongForMode =
      this.process &&
      this.activeServerBinaryPath &&
      ((value && this.isCudaServerBinaryPath(this.activeServerBinaryPath)) ||
        (!value &&
          !this.cudaDisabledForSession &&
          gpuBinaryManager.getCudaBinaryPath() &&
          !this.isCudaServerBinaryPath(this.activeServerBinaryPath)));

    const retryCudaAfterPreviousFailure = !value && this.forceCpu && this.cudaDisabledForSession;

    if (this.forceCpu === value && !activeBinaryIsWrongForMode && !retryCudaAfterPreviousFailure) {
      return;
    }
    this.forceCpu = value;
    if (!value) {
      this.cudaDisabledForSession = false;
      this._cudaDisabledAt = null;
      this._cudaFailureCount = 0;
      this._lastCudaStartupFailure = null;
      this._cudaBlockedByPolicy = false;
    }
    this.cachedServerBinaryPath = null;
    await this._stopForSettingsChange();
    debugLogger.info("WhisperServer: forceCpu applied", {
      forceCpu: value,
      stoppedWrongModeServer: !!activeBinaryIsWrongForMode,
      retriedCudaAfterPreviousFailure: retryCudaAfterPreviousFailure,
    });
  }

  async invalidateServerCache({ stopRunningServer = false } = {}) {
    this.cachedServerBinaryPath = null;
    // Every caller invalidates because a CUDA engine was just installed,
    // updated, or migrated. Prior startup-failure evidence no longer applies
    // to the new binary, so let the next start try CUDA immediately instead
    // of waiting out the retry backoff.
    this.cudaDisabledForSession = false;
    this._cudaDisabledAt = null;
    this._cudaFailureCount = 0;
    this._lastCudaStartupFailure = null;
    this._cudaBlockedByPolicy = false;
    if (stopRunningServer && this.process) {
      await this._stopForSettingsChange();
    }
  }

  /**
   * The user asked to try the graphics card again, as setup's "Try the
   * graphics card again" button does. The automatic retry waits out a backoff
   * of up to 30 minutes, and until then every start reuses the CPU fallback,
   * so the button failed at once. This makes the retry due now; the next
   * start() then restarts a warm CPU-fallback server on the CUDA binary,
   * still never under a transcription in flight.
   *
   * Kept apart from setForceCpu(false), which every settings sync calls and
   * which must keep honouring the backoff.
   *
   * @returns {boolean} true when a CUDA retry was armed.
   */
  retryCudaNow() {
    if (this.forceCpu || !this.cudaDisabledForSession) return false;
    // A Windows block suppresses the schedule; the user may have lifted it.
    this._cudaBlockedByPolicy = false;
    this._cudaDisabledAt = Date.now() - this.getCudaRetryDelayMs();
    this.cachedServerBinaryPath = null;
    debugLogger.info("WhisperServer: CUDA retry requested by the user", {
      failureCount: this._cudaFailureCount,
    });
    return true;
  }

  getCudaRetryDelayMs() {
    const index = Math.min(Math.max(this._cudaFailureCount, 1), CUDA_RETRY_BACKOFF_MS.length) - 1;
    return CUDA_RETRY_BACKOFF_MS[index];
  }

  getNextCudaRetryAt() {
    if (!this.cudaDisabledForSession || this._cudaDisabledAt === null) return null;
    // An OS-level block does not heal with time; retrying only re-triggers it
    // (and, with Smart App Control, another system notification each time).
    // Re-enabling GPU in Settings or installing a new engine clears the flag
    // and forces a fresh attempt.
    if (this._cudaBlockedByPolicy) return null;
    return this._cudaDisabledAt + this.getCudaRetryDelayMs();
  }

  isCudaRetryDue() {
    const retryAt = this.getNextCudaRetryAt();
    return retryAt !== null && Date.now() >= retryAt;
  }

  _notifyEngineFallbackChanged(payload) {
    if (typeof this.onEngineFallbackChanged !== "function") return;
    try {
      this.onEngineFallbackChanged(payload);
    } catch (err) {
      debugLogger.warn("Engine fallback listener threw", { error: err.message });
    }
  }

  getServerBinaryPath() {
    // A CUDA startup failure disables the CUDA binary temporarily, not for the
    // whole session: failures during NVIDIA driver updates clear up on their
    // own, so retry after a backoff instead of staying on CPU until restart.
    const cudaRetryDue = !this.forceCpu && this.cudaDisabledForSession && this.isCudaRetryDue();
    if (cudaRetryDue) {
      this.cachedServerBinaryPath = null;
    }

    if (this.cachedServerBinaryPath) return this.cachedServerBinaryPath;

    if (!this.forceCpu && (!this.cudaDisabledForSession || cudaRetryDue)) {
      const cudaPath = gpuBinaryManager.getCudaBinaryPath();
      if (cudaPath) {
        debugLogger.info("WhisperServer: using CUDA binary", {
          cudaPath,
          retryAfterFailure: cudaRetryDue,
        });
        this.cachedServerBinaryPath = cudaPath;
        return cudaPath;
      }
    } else {
      debugLogger.info("WhisperServer: CUDA binary skipped", {
        reason: this.forceCpu ? "CPU mode forced" : "disabled after startup failure",
        nextRetryAt: this.getNextCudaRetryAt(),
      });
    }

    const cpuPath = this.getCpuServerBinaryPath();
    if (cpuPath) this.cachedServerBinaryPath = cpuPath;
    return cpuPath;
  }

  getCpuServerBinaryPath() {
    const platform = process.platform;
    const arch = process.arch;
    const platformArch = `${platform}-${arch}`;
    const binaryName =
      platform === "win32"
        ? `whisper-server-${platformArch}.exe`
        : `whisper-server-${platformArch}`;
    const genericName = platform === "win32" ? "whisper-server.exe" : "whisper-server";

    const candidates = [];

    if (process.resourcesPath) {
      candidates.push(
        path.join(process.resourcesPath, "bin", binaryName),
        path.join(process.resourcesPath, "bin", genericName)
      );
    }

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

  /**
   * Accumulates startup output until the backend lines can be read out of it.
   * A single line can arrive split across chunks, so this keeps the head of the
   * stream rather than testing each chunk on its own; the lines appear within
   * the first few hundred bytes, so the cap can never cut them off.
   */
  scanForBackend(text) {
    if (this.observedBackend !== null || !text) return;
    if (this.backendScanBuffer === undefined) this.backendScanBuffer = "";
    if (this.backendScanBuffer.length < BACKEND_SCAN_LIMIT) {
      this.backendScanBuffer += text;
    }
    const backend = detectServerBackend(this.backendScanBuffer);
    if (backend) {
      this.observedBackend = backend;
      this.backendScanBuffer = "";
      debugLogger.debug("whisper-server backend detected", { backend });
    }
  }

  /**
   * "cuda" or "cpu" for the running server, preferring what it reported over
   * what its binary is called. Callers that need "is anything running at all"
   * check activeServerBinaryPath first.
   */
  resolveEffectiveEngine() {
    if (this.observedBackend) return this.observedBackend;
    return this.isCudaServerBinaryPath(this.activeServerBinaryPath) ? "cuda" : "cpu";
  }

  isCudaServerBinaryPath(serverBinary) {
    return !!serverBinary && /-cuda(?:\.exe)?$/i.test(path.basename(serverBinary));
  }

  isMissingDllStartupFailure(error) {
    const exitCode = error?.exitCode;
    if (
      exitCode === WINDOWS_STATUS_DLL_NOT_FOUND ||
      exitCode === WINDOWS_STATUS_DLL_NOT_FOUND_SIGNED
    ) {
      return true;
    }

    const message = error?.message || "";
    return (
      message.includes(String(WINDOWS_STATUS_DLL_NOT_FOUND)) ||
      message.includes(String(WINDOWS_STATUS_DLL_NOT_FOUND_SIGNED)) ||
      /STATUS_DLL_NOT_FOUND/i.test(message)
    );
  }

  /**
   * True when Windows refused to start the engine outright, rather than the
   * engine starting and then failing.
   *
   * Smart App Control blocks unsigned executables with "An Application Control
   * policy has blocked this file", but that text never reaches Node: the spawn
   * fails with `spawn UNKNOWN` (errno -4094) and no detail. Antivirus
   * quarantine produces the same shape. What separates it from a missing file
   * is that the binary is still on disk, and from a missing DLL that the
   * process never ran at all (a DLL failure has an exit code).
   *
   * This matters because such a block is permanent for the session — retrying
   * re-triggers the OS block every time and can never succeed.
   */
  isBlockedByWindowsPolicyFailure(error, serverBinary) {
    if (process.platform !== "win32") return false;
    if (this.isMissingDllStartupFailure(error)) return false;
    // A process that started and then exited is a different failure entirely.
    if (error?.exitCode !== undefined && error?.exitCode !== null) return false;

    const code = error?.code ? String(error.code).toUpperCase() : "";
    const message = error?.message || "";
    const isSpawnRefusal =
      ["UNKNOWN", "EACCES", "EPERM"].includes(code) ||
      /\bspawn\s+(UNKNOWN|EACCES|EPERM)\b/i.test(message);
    if (!isSpawnRefusal) return false;

    // ENOENT-style "file is gone" must not be reported as a policy block.
    try {
      return !!serverBinary && fs.existsSync(serverBinary);
    } catch {
      return false;
    }
  }

  isRecoverableCudaStartupFailure(error) {
    const message = error?.message || "";
    const code = error?.code ? String(error.code).toUpperCase() : "";
    const syscall = error?.syscall ? String(error.syscall).toLowerCase() : "";
    const recoverableSpawnCodes = new Set(["ENOENT", "EACCES", "EPERM", "UNKNOWN"]);

    return (
      this.isMissingDllStartupFailure(error) ||
      recoverableSpawnCodes.has(code) ||
      syscall.startsWith("spawn") ||
      /\bspawn\s+(UNKNOWN|ENOENT|EACCES|EPERM)\b/i.test(message) ||
      message.includes("process died during startup") ||
      message.includes("failed to start within")
    );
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
    // A warm CPU-fallback server must not keep serving past the CUDA retry
    // window, otherwise the automatic retry never runs. Force a restart so the
    // next startup attempts the CUDA binary again. Not under a transcription
    // in flight, though: the restart would kill it, and the retry is just as
    // due on the next start.
    const cudaRetryWanted =
      !this.forceCpu &&
      this.cudaDisabledForSession &&
      this.isCudaRetryDue() &&
      this.activeTranscriptions === 0 &&
      this.ready &&
      this.activeServerBinaryPath &&
      !this.isCudaServerBinaryPath(this.activeServerBinaryPath) &&
      !!gpuBinaryManager.getCudaBinaryPath();

    // A settings change that had to wait for a transcription is applied by
    // the first start after it, through the ordinary restart below. The flag
    // stays set until that restart really happens.
    const settingsRestartDue = () =>
      this.restartPendingForSettings && this.activeTranscriptions === 0;

    // Fast path: server is already running with the right model and no startup
    // is in progress.  Just bump the usage timestamp and return immediately.
    const wantsPrintRealtime = options.printRealtime === true;
    if (
      !cudaRetryWanted &&
      !settingsRestartDue() &&
      this.ready &&
      this.loadedModelPath === modelPath &&
      this.printRealtimeEnabled === wantsPrintRealtime &&
      !this.startupPromise
    ) {
      this.lastUsedTime = Date.now();
      this.stoppedDueToIdle = false;
      this._scheduleIdleCheck();
      return;
    }

    // If a startup is already in-flight for this exact model, share the promise
    // so the second caller waits for the same result instead of spawning again.
    // One that a stop has cancelled is queued behind instead.
    const cancelsAtStart = this.startupCancels;
    const isCancelled = () => this.startupCancels !== cancelsAtStart;
    if (
      this.startupPromise &&
      this.startupCancelsAtClaim === cancelsAtStart &&
      this.modelPath === modelPath &&
      this.printRealtimeEnabled === wantsPrintRealtime
    ) {
      return this.startupPromise;
    }

    // A file run can take an hour. Restarting under it for a dictation on
    // another model threw away every piece it had finished, so the dictation
    // is refused instead and the user is told why. Checked again after any
    // startup this one queues behind, which may be the file's own.
    const refuseForFileRun = () => {
      if (
        options.fileMode === true ||
        this.activeFileTranscriptions === 0 ||
        (this.loadedModelPath === modelPath && this.printRealtimeEnabled === wantsPrintRealtime)
      ) {
        return;
      }
      debugLogger.info("whisper-server is transcribing a file; refusing a restart for", {
        modelPath,
        loadedModelPath: this.loadedModelPath,
      });
      throw Object.assign(new Error("A file is being transcribed"), {
        code: WHISPER_BUSY_WITH_FILE,
      });
    };
    refuseForFileRun();

    // A different model was requested (or no startup was in progress).
    // We must serialise through the existing in-flight promise (if any) so that
    // we never run _doStart concurrently.  Assign both startupPromise and
    // modelPath *before* any await so that a concurrent caller arriving while
    // we are awaiting stop() or _doStart() will see the new values and share
    // this promise rather than spawning a second server process.
    const prev = this.startupPromise ?? Promise.resolve();
    this.modelPath = modelPath; // claim the slot early

    const startup = prev
      .catch(() => {}) // don't let a failed previous startup block the new one
      .then(async () => {
        // Re-check after the previous promise settled: the server may have
        // become ready for this model (e.g. from a concurrent caller).
        if (
          !cudaRetryWanted &&
          !settingsRestartDue() &&
          this.ready &&
          this.loadedModelPath === modelPath &&
          this.printRealtimeEnabled === wantsPrintRealtime
        ) {
          this.lastUsedTime = Date.now();
          this.stoppedDueToIdle = false;
          this._scheduleIdleCheck();
          return;
        }
        if (await this._keepBusyServer(modelPath, wantsPrintRealtime)) return;
        refuseForFileRun();
        if (this.process) await this.stop();
        this.restartPendingForSettings = false;
        await this._doStart(modelPath, options, isCancelled);
      });

    this.startupPromise = startup;
    this.startupCancelsAtClaim = cancelsAtStart;

    return startup.finally(() => {
      // Only clear the slot if nothing newer has claimed it.
      if (this.startupPromise === startup) {
        this.startupPromise = null;
      }
    });
  }

  /**
   * A restart kills whatever the server is transcribing. One failed health
   * probe on a busy PC marks a working server not ready, and the next
   * dictation's start then restarted it under a file transcription that was
   * minutes in. While the server holds the model asked for and has work in
   * flight, ask it again and keep it once it answers. A server that stays
   * silent is restarted when the work has ended or the wait limit has passed,
   * whichever comes first.
   *
   * @returns {Promise<boolean>} true when the running server is kept.
   */
  async _keepBusyServer(modelPath, wantsPrintRealtime) {
    const busyProcess = this.process;
    const holdsTheModel = () =>
      this.process === busyProcess &&
      this.loadedModelPath === modelPath &&
      this.printRealtimeEnabled === wantsPrintRealtime;
    if (!busyProcess || this.activeTranscriptions === 0 || !holdsTheModel()) return false;

    const waitStarted = Date.now();
    debugLogger.info("whisper-server is busy and marked not ready; probing before a restart");
    for (;;) {
      const healthy = await this.checkHealth();
      if (!holdsTheModel()) return false;
      if (healthy) {
        debugLogger.info("whisper-server answers while busy; keeping it", {
          waitedMs: Date.now() - waitStarted,
        });
        this.ready = true;
        this.lastUsedTime = Date.now();
        this.stoppedDueToIdle = false;
        this._scheduleIdleCheck();
        return true;
      }
      const waitedMs = Date.now() - waitStarted;
      if (this.activeTranscriptions === 0 || waitedMs >= BUSY_SERVER_WAIT_LIMIT_MS) {
        debugLogger.warn("whisper-server did not answer; restarting it", {
          waitedMs,
          activeTranscriptions: this.activeTranscriptions,
        });
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, BUSY_SERVER_RECHECK_MS));
    }
  }

  async _doStart(modelPath, options = {}, isCancelled = () => false) {
    throwIfStartCancelled(isCancelled);
    const serverBinary = this.getServerBinaryPath();
    if (!serverBinary) throw new Error("whisper-server binary not found");
    if (!fs.existsSync(modelPath)) throw new Error(`Model file not found: ${modelPath}`);

    if (this.isCudaServerBinaryPath(serverBinary)) {
      await gpuBinaryManager.provideCudaRuntime();
    }

    try {
      if (this.isCudaServerBinaryPath(serverBinary)) {
        // The engine was downloaded at runtime and runs with the user's rights,
        // so it starts only while it carries the publisher's signature. Engines
        // installed before the package hash was pinned get checked here too.
        const signature = await gpuBinaryManager.verifyCudaEngine(serverBinary);
        throwIfStartCancelled(isCancelled);
        if (!signature.ok) {
          throw Object.assign(new Error(signature.message), {
            code: ENGINE_NOT_TRUSTED,
            engineCheckKind: signature.kind,
          });
        }
      }
      await this._startWithBinary(serverBinary, modelPath, options, isCancelled);
      if (this.isCudaServerBinaryPath(serverBinary)) {
        // Restored only when the engine's own startup output says it runs on
        // the GPU: the CUDA build can start and still compute on the CPU.
        // whisper.cpp prints that line while it loads the model, before its
        // health check answers, so it is known by now.
        const recovered = this.cudaDisabledForSession && this.observedBackend === "cuda";
        if (this.cudaDisabledForSession && this.observedBackend === null) {
          // Nobody is told the GPU is back, so leave a trace of why.
          debugLogger.warn("CUDA engine started after a failure but printed no backend line", {
            cudaPath: serverBinary,
          });
        }
        this.cudaDisabledForSession = false;
        this._cudaDisabledAt = null;
        this._cudaFailureCount = 0;
        this._lastCudaStartupFailure = null;
        this._cudaBlockedByPolicy = false;
        if (recovered) {
          this._notifyEngineFallbackChanged({ active: false, recovered: true });
        } else if (this.observedBackend === "cpu" && !this._gpuEngineOnCpuNoticeSent) {
          // The GPU engine found no graphics card it could use and runs on the
          // CPU. Nothing failed, so no fallback fires and no retry is armed:
          // restarting a working engine would be worse. Tell the user once.
          this._gpuEngineOnCpuNoticeSent = true;
          this._notifyEngineFallbackChanged({ active: false, gpuEngineOnCpu: true });
        }
      }
    } catch (error) {
      // A stop that killed the starting engine is not the engine failing.
      throwIfStartCancelled(isCancelled);
      const untrusted = error?.code === ENGINE_NOT_TRUSTED;
      if (
        !this.isCudaServerBinaryPath(serverBinary) ||
        (!untrusted && !this.isRecoverableCudaStartupFailure(error))
      ) {
        throw error;
      }

      const blockedByPolicy =
        !untrusted && this.isBlockedByWindowsPolicyFailure(error, serverBinary);
      // A file that fails the check stays failed until the engine is installed
      // again, and a PC that will not run PowerShell stays that way. A check
      // Windows could not finish may work on the next retry.
      const noRetryTimer =
        untrusted &&
        (error.engineCheckKind === "unsigned_engine" ||
          error.engineCheckKind === "engine_check_blocked");

      if (untrusted) {
        debugLogger.warn("CUDA engine failed its signature check, falling back to CPU binary", {
          cudaPath: serverBinary,
          kind: error.engineCheckKind,
          error: error.message,
        });
      } else if (blockedByPolicy) {
        debugLogger.warn(
          "CUDA binary was blocked by Windows (Smart App Control or antivirus), falling back to CPU binary and disabling retries",
          {
            cudaPath: serverBinary,
            error: error.message,
            code: error.code,
          }
        );
      } else if (this.isMissingDllStartupFailure(error)) {
        debugLogger.warn("CUDA binary failed (missing DLLs), falling back to CPU binary", {
          cudaPath: serverBinary,
          error: error.message,
          exitCode: error.exitCode,
        });
      } else {
        debugLogger.warn("CUDA binary failed during startup, falling back to CPU binary", {
          cudaPath: serverBinary,
          error: error.message,
          exitCode: error.exitCode,
        });
      }

      this.cudaDisabledForSession = true;
      this._cudaDisabledAt = Date.now();
      this._cudaFailureCount += 1;
      this._cudaBlockedByPolicy = blockedByPolicy || noRetryTimer;
      this._lastCudaStartupFailure = {
        kind: untrusted
          ? error.engineCheckKind
          : blockedByPolicy
            ? "blocked_by_os"
            : this.isMissingDllStartupFailure(error)
              ? "missing_dll_or_runtime"
              : "startup_failure",
        message: error.message || String(error),
        code: error.code || null,
        exitCode: error.exitCode ?? null,
        syscall: error.syscall || null,
      };
      this.cachedServerBinaryPath = null;
      // Only notify on the transition *into* fallback, not on every re-failed
      // retry. _cudaFailureCount was just bumped and resets to 0 on recovery,
      // so a count of 1 means we just entered the fallback state (either the
      // first failure or a new failure after a prior recovery).
      if (this._cudaFailureCount === 1) {
        this._notifyEngineFallbackChanged({
          active: true,
          reason: "cuda_startup_failure",
          kind: this._lastCudaStartupFailure.kind,
          message: this._lastCudaStartupFailure.message,
          failureCount: this._cudaFailureCount,
          nextRetryAt: this.getNextCudaRetryAt(),
        });
      }

      const cpuBinary = this.getCpuServerBinaryPath();
      if (!cpuBinary) {
        throw error;
      }

      this.cachedServerBinaryPath = cpuBinary;
      try {
        await this._startWithBinary(cpuBinary, modelPath, options, isCancelled);
      } catch (cpuError) {
        debugLogger.error("CPU binary fallback failed after CUDA startup failure", {
          cudaPath: serverBinary,
          cpuPath: cpuBinary,
          cudaError: error.message,
          cudaExitCode: error.exitCode,
          cpuError: cpuError.message,
          cpuExitCode: cpuError.exitCode,
        });
        throw new Error(
          `Local transcription failed: GPU binary failed (missing CUDA runtime) and CPU binary also failed: ${cpuError.message}`
        );
      }
    }
  }

  async _startWithBinary(serverBinary, modelPath, options = {}, isCancelled = () => false) {
    const port = await this.findAvailablePort();
    // The last wait before the spawn: a server launched past a stop is one
    // nothing will ever stop.
    throwIfStartCancelled(isCancelled);
    this.port = port;
    this.modelPath = modelPath;
    // A new one per launch, so a prefix that ever leaks dies with its process.
    const requestPathPrefix = `/pt-${crypto.randomBytes(16).toString("hex")}`;
    this.requestPathPrefix = requestPathPrefix;

    // Check for FFmpeg first - only use --convert flag if FFmpeg is available
    const ffmpegPath = this.getFFmpegPath();
    const spawnEnv = { ...process.env };
    const pathSep = process.platform === "win32" ? ";" : ":";

    // Add the whisper-server directory to PATH so any companion DLLs are found
    const serverBinaryDir = path.dirname(serverBinary);
    spawnEnv.PATH = serverBinaryDir + pathSep + (process.env.PATH || "");
    if (process.platform !== "win32") {
      spawnEnv.LD_LIBRARY_PATH = serverBinaryDir + pathSep + (process.env.LD_LIBRARY_PATH || "");
    }

    // FFmpeg is required for pre-converting audio to 16kHz mono WAV
    this.canConvert = !!ffmpegPath;
    if (ffmpegPath) {
      const ffmpegDir = path.dirname(ffmpegPath);
      spawnEnv.PATH = ffmpegDir + pathSep + spawnEnv.PATH;
    } else {
      debugLogger.warn("FFmpeg not found - whisper-server will only accept 16kHz mono WAV");
    }

    // whisper-server reads its command line in the ANSI code page, which cannot
    // carry a user folder such as C:\Users\Søren: the server aborts on it. A
    // model path outside ASCII therefore starts the server in the model's
    // folder with the bare file name. See ansiArgvPaths.js.
    const modelArgv = planAnsiArgvPaths([modelPath]);
    const serverCwd = modelArgv.cwd || serverBinaryDir;

    const args = this.buildServerArgs(modelArgv.paths[0], options);
    const shownArgs = args.map((arg) => maskRequestPath(arg, requestPathPrefix));

    debugLogger.debug("Starting whisper-server", {
      port: this.port,
      modelPath,
      serverBinary,
      args: shownArgs,
      cwd: serverCwd,
    });

    let stderrBuffer = "";
    let exitCode = null;
    let startupError = null;
    // Belongs to the process about to be spawned, so the previous one's answer
    // cannot outlive it.
    this.observedBackend = null;
    this.backendScanBuffer = "";

    try {
      this.process = this._spawnServer(serverBinary, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: spawnEnv,
        cwd: serverCwd,
      });
    } catch (error) {
      debugLogger.error("whisper-server spawn failed", {
        error: error.message,
        code: error.code,
        errno: error.errno,
        syscall: error.syscall,
        serverBinary,
      });
      throw error;
    }

    // stop() gives up on a process that does not close within five seconds,
    // so this one can still be alive when the next server has taken its place.
    // Its late events must not touch state that describes that next server.
    const child = this.process;

    // The argv this process was handed, taken from the same array that was
    // passed to spawn() rather than rebuilt afterwards, request path masked.
    this.lastSpawn = {
      binary: serverBinary,
      args: shownArgs,
      // A bare --model file name is relative to this folder.
      cwd: serverCwd,
      pid: this.process?.pid ?? null,
      forceCpu: this.forceCpu,
      startedAt: Date.now(),
    };

    this.process.stdout.on("data", (data) => {
      if (this.process !== child) return;
      const text = data.toString();
      if (this.stdoutCapture !== null) this.stdoutCapture += text;
      this.scanForBackend(text);
      debugLogger.debug("whisper-server stdout", { data: text.trim() });
    });

    this.process.stderr.on("data", (data) => {
      const text = data.toString();
      // The usage text whisper-server prints when it rejects an argument lists
      // the request path, and startup errors quote this buffer.
      const shown = maskRequestPath(text, requestPathPrefix);
      stderrBuffer = appendBoundedText(stderrBuffer, shown);
      if (this.process !== child) return;
      if (this.stdoutCapture !== null) this.stdoutCapture += text;
      this.scanForBackend(text);
      debugLogger.debug("whisper-server stderr", { data: shown.trim() });
    });

    this.process.on("error", (error) => {
      startupError = error;
      debugLogger.error("whisper-server process error", {
        error: error.message,
        code: error.code,
        errno: error.errno,
        syscall: error.syscall,
        serverBinary,
      });
      if (this.process === child) this.ready = false;
    });

    this.process.on("close", (code) => {
      exitCode = code;
      debugLogger.debug("whisper-server process exited", { code });
      if (this.process !== child) return;
      this.ready = false;
      this.printRealtimeEnabled = false;
      this.stdoutCapture = null;
      this.process = null;
      this.activeServerBinaryPath = null;
      this.observedBackend = null;
      this.loadedModelPath = null;
      this.stopHealthCheck();
      this._clearIdleCheck();
    });

    try {
      await this.waitForReady(() => ({ stderr: stderrBuffer, exitCode, startupError }));
      this.printRealtimeEnabled = options.printRealtime === true;
      this.loadedModelPath = modelPath;
      this.modelPath = modelPath;
    } catch (error) {
      debugLogger.error("whisper-server failed readiness check", {
        error: error.message,
        serverBinary,
        exitCode: error.exitCode,
      });
      await this.stop();
      throw error;
    }

    this.startHealthCheck();

    this.activeServerBinaryPath = serverBinary;

    // Initialize idle timer on successful start.
    this.lastUsedTime = Date.now();
    this.stoppedDueToIdle = false;
    this._scheduleIdleCheck();

    debugLogger.info("whisper-server started successfully", {
      port: this.port,
      model: path.basename(modelPath),
      modelPath,
      pid: this.process?.pid || null,
      serverBinary,
    });
  }

  _spawnServer(serverBinary, args, options) {
    return spawn(serverBinary, args, options);
  }

  async waitForReady(getProcessInfo) {
    const startTime = Date.now();
    let pollCount = 0;

    // Poll every 100ms during startup (faster than ongoing health checks at 5000ms)
    // This saves 0-400ms average vs 500ms polling
    const STARTUP_POLL_INTERVAL_MS = 100;

    while (Date.now() - startTime < STARTUP_TIMEOUT_MS) {
      const info = getProcessInfo ? getProcessInfo() : {};

      if (info.startupError) {
        const error = info.startupError;
        const stderr = info.stderr ? info.stderr.trim().slice(0, 200) : "";
        if (stderr && !error.stderr) error.stderr = stderr;
        if (info.exitCode !== null && error.exitCode === undefined) {
          error.exitCode = info.exitCode;
        }
        throw error;
      }

      if (!this.process || this.process.killed) {
        const stderr = info.stderr ? info.stderr.trim().slice(0, 200) : "";
        const details = stderr || (info.exitCode !== null ? `exit code: ${info.exitCode}` : "");
        const error = new Error(
          `whisper-server process died during startup${details ? `: ${details}` : ""}`
        );
        error.exitCode = info.exitCode;
        error.stderr = stderr;
        throw error;
      }

      pollCount++;
      if (await this.checkHealth()) {
        this.ready = true;
        debugLogger.debug("whisper-server ready", {
          startupTimeMs: Date.now() - startTime,
          pollCount,
        });
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_INTERVAL_MS));
    }

    throw new Error(`whisper-server failed to start within ${STARTUP_TIMEOUT_MS}ms`);
  }

  checkHealth() {
    if (!this.requestPathPrefix) return Promise.resolve(false);

    return new Promise((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: `${this.requestPathPrefix}/health`,
          method: "GET",
          timeout: HEALTH_CHECK_TIMEOUT_MS,
        },
        (res) => {
          // 200, not just any answer: it proves the server serves this launch's
          // prefix and has its model loaded (it answers 503 while loading one).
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

  startHealthCheck() {
    this.stopHealthCheck();
    this.healthCheckInterval = setInterval(async () => {
      if (!this.process) {
        this.stopHealthCheck();
        return;
      }
      const probed = this.process;
      const healthy = await this.checkHealth();
      // A restart while the probe ran has a readiness check of its own.
      if (this.process !== probed) return;
      if (!healthy) {
        debugLogger.warn("whisper-server health check failed");
        this.ready = false;
      } else if (!this.ready) {
        // One slow probe on a busy or just-woken PC must not leave a working
        // server marked down: that stops the idle unload and makes the next
        // dictation restart it from cold.
        debugLogger.info("whisper-server answers its health check again");
        this.ready = true;
        if (!this.idleCheckTimeout) this._scheduleIdleCheck();
      }
    }, HEALTH_CHECK_INTERVAL_MS);
  }

  stopHealthCheck() {
    if (this.healthCheckInterval) {
      clearInterval(this.healthCheckInterval);
      this.healthCheckInterval = null;
    }
  }

  _clearIdleCheck() {
    if (this.idleCheckTimeout) {
      clearTimeout(this.idleCheckTimeout);
      this.idleCheckTimeout = null;
    }
  }

  _scheduleIdleCheck() {
    this._clearIdleCheck();

    // If never used yet or not running, don't schedule.
    if (!this.process || !this.ready) return;
    if (!this.lastUsedTime) this.lastUsedTime = Date.now();

    const now = Date.now();
    const idleForMs = now - this.lastUsedTime;
    const effectiveTimeout = this.idleTimeoutMs || 0;

    // Disabled => never schedule.
    if (effectiveTimeout <= 0) return;

    // A longer wait is cut to one Node can keep; the check then schedules the rest.
    const remainingMs = clampTimerDelay(effectiveTimeout - idleForMs);

    this.idleCheckTimeout = setTimeout(() => {
      // Fire-and-forget. If it errors, we just log.
      this.checkIdleAndStop().catch((err) => {
        debugLogger.warn("Idle check failed", { error: err.message });
      });
    }, remainingMs);
  }

  async checkIdleAndStop() {
    // No process => nothing to do.
    if (!this.process || !this.ready) return false;

    if (this.activeTranscriptions > 0) {
      this.lastUsedTime = Date.now();
      this.stoppedDueToIdle = false;
      this._scheduleIdleCheck();
      return false;
    }

    const now = Date.now();
    const last = this.lastUsedTime || 0;
    const idleForMs = now - last;

    const effectiveTimeout = this.idleTimeoutMs || 0;
    if (effectiveTimeout <= 0) return false;

    if (idleForMs < effectiveTimeout) {
      // Still active enough; reschedule next check.
      this._scheduleIdleCheck();
      return false;
    }

    debugLogger.info("Stopping whisper-server due to inactivity", {
      idleForMs,
      idleTimeoutMs: effectiveTimeout,
    });

    this.stoppedDueToIdle = true;
    await this.stop();
    return true;
  }

  setIdleTimeoutMs(ms) {
    const parsed = Number(ms);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error("Invalid idle timeout");
    }
    this.idleTimeoutMs = parsed;

    // Reschedule with new timeout immediately.
    if (this.process && this.ready) {
      this._scheduleIdleCheck();
    }

    debugLogger.info("Updated whisper-server idle timeout", {
      idleTimeoutMs: this.idleTimeoutMs,
    });

    return { success: true, idleTimeoutMs: this.idleTimeoutMs };
  }

  isProcessing() {
    return this.activeTranscriptions > 0;
  }

  /**
   * A file run holds the server from before its model starts loading until
   * its last piece. Counting only inside transcribe() left the model load
   * open, and a dictation queued behind it restarted the server anyway.
   */
  beginFileRun() {
    this.activeFileTranscriptions += 1;
  }

  endFileRun() {
    this.activeFileTranscriptions = Math.max(0, this.activeFileTranscriptions - 1);
  }

  async transcribe(audioBuffer, options = {}) {
    if (!this.ready || !this.process) {
      throw new Error("whisper-server is not running");
    }
    this.activeTranscriptions += 1;
    this.lastUsedTime = Date.now();
    this.stoppedDueToIdle = false;
    this._scheduleIdleCheck();

    // Debug: Log audio buffer info
    debugLogger.debug("whisper-server transcribe called", {
      bufferLength: audioBuffer?.length || 0,
      bufferType: audioBuffer?.constructor?.name,
      firstBytes:
        audioBuffer?.length >= 16
          ? Array.from(audioBuffer.slice(0, 16))
              .map((b) => b.toString(16).padStart(2, "0"))
              .join(" ")
          : "too short",
    });

    try {
      const {
        language,
        allowedLanguages,
        translate,
        initialPrompt,
        inputFileName,
        fileMode = false,
        noiseReduction = false,
        speakerDetection = false,
        diarize = false,
        vad = false,
        longSessionChunk = false,
        longSessionFinalChunk = false,
        trimTrailingSilence = false,
        speechPieces = true,
        // Filled with how long each stage took, for the dictation timing log.
        stageTimings = null,
        onProgress,
        signal,
      } = options;

      // Checked before anything expensive happens, so a bad code costs a fast
      // error instead of a conversion, a decode, and the server's life.
      assertKnownWhisperLanguage(language);
      throwIfCancelled(signal);

      // Always convert to 16kHz mono WAV - whisper.cpp requires this exact format
      let finalBuffer = audioBuffer;
      if (!this.canConvert) {
        throw new Error("FFmpeg not found - required for audio conversion");
      }

      if (typeof onProgress === "function") {
        onProgress({ stage: "converting", percentage: 0 });
      }

      // Where the speech detector heard the dictation end, in the audio that
      // is sent. Text Whisper places after it was not spoken.
      let speechEndSeconds = null;
      let detectedSpeechSeconds;
      finalBuffer = await this._convertToWav(audioBuffer, inputFileName, {
        onSpeechPrepared: ({ speechEndSample, detectedSpeechSeconds: seconds }) => {
          speechEndSeconds = Number.isInteger(speechEndSample) ? speechEndSample / 16000 : null;
          detectedSpeechSeconds = seconds;
        },
        // whisper.cpp stereo diarization needs two channels; tdrz/tinydiarize stays mono.
        channels: fileMode && diarize ? 2 : 1,
        noiseReduction: fileMode && noiseReduction,
        longSessionChunk,
        trimTrailingSilence,
        dropSilentResult: longSessionChunk,
        speechCleanup: !fileMode,
        stageTimings,
        signal,
      });

      // FFmpeg cannot be interrupted usefully, but a cancel that landed during
      // the conversion must not go on to spend the decode.
      throwIfCancelled(signal);

      if (longSessionChunk && (parseWavPcmInfo(finalBuffer)?.dataSize ?? 0) === 0) {
        debugLogger.info("Long-session chunk held no speech after trimming; skipping inference");
        return { text: "" };
      }

      // A file is cut where the speaker pauses, into pieces Whisper's own
      // window holds. Stereo diarization needs both channels intact, and
      // tinydiarize marks a turn only inside one request, so a turn landing on
      // a cut - and pauses are where turns happen - would vanish. A detector
      // that is missing or heard nothing also leaves the old split below.
      const filePieces =
        fileMode && speechPieces && !diarize && !speakerDetection
          ? await this._planFileSpeechPieces(finalBuffer, signal)
          : null;
      throwIfCancelled(signal);

      // Dictations need bounded requests well before the long-file threshold.
      // A decoder that loses its place must not take the remaining minutes
      // with it. Reuse the PCM splitter so all audio, including the tail, is
      // submitted once, with seams placed near pauses where possible.
      const chunks =
        filePieces ||
        this._splitWavIntoTranscriptionChunks(finalBuffer, {
          thresholdSeconds: fileMode
            ? WHISPER_LONG_AUDIO_THRESHOLD_SECONDS
            : WHISPER_DICTATION_THRESHOLD_SECONDS,
        });
      if (chunks.length > 1 && !filePieces) {
        debugLogger.info("Long audio detected; transcribing in chunks", {
          chunks: chunks.length,
          totalDurationSeconds: chunks.reduce((sum, chunk) => sum + chunk.durationSeconds, 0),
          chunkSeconds: WHISPER_CHUNK_SECONDS,
        });
      }

      // How much audio this run is about to decode. It is the only quantity the
      // pipeline actually knows in advance: whisper-server reports a request
      // when it finishes and nothing before that, so a single-chunk run has no
      // percentage to give and the page must not invent one. Sent so the page
      // can say what the wait is for ("18m 42s of audio") instead of animating
      // a bar that is not measuring anything.
      // Speech pieces leave the pauses out, but the page names the file's own
      // length, which is the number the user recognises.
      const audioSeconds = filePieces
        ? parseWavPcmInfo(finalBuffer)?.durationSeconds || 0
        : chunks.reduce((sum, chunk) => sum + (chunk.durationSeconds || 0), 0);

      if (typeof onProgress === "function") {
        onProgress({
          stage: "transcribing",
          percentage: 0,
          chunksTotal: chunks.length,
          chunksCompleted: 0,
          audioSeconds,
        });
      }

      // Whisper decides the language independently for every request it gets.
      // Left alone, a chunked recording re-rolls that decision per chunk, and
      // languages with close neighbours (Danish against Norwegian and Swedish)
      // lose some of the rolls — so a recording comes back partly transcribed
      // as a language nobody spoke. Detect once, then pin it for the rest of
      // the audio, which is what upstream Whisper does for long-form input.
      const explicitLanguage = language && language !== "auto" ? language : null;
      let lockedLanguage = explicitLanguage;

      // A dictation ends where its last piece ends. A long dictation arrives
      // as one call per chunk, and only its final chunk does.
      const endsDictation = (index) =>
        !fileMode && index === chunks.length - 1 && (!longSessionChunk || longSessionFinalChunk);

      // Segment times cost about a third more decode time (0.35 s against
      // 0.27 s per Turbo request on a GPU, measured 7 Dec 2026), so a known
      // language asks for them only where they are used: the last piece of a
      // dictation, which is the one that ends where speech ends.
      const wantsSegments = (index) => endsDictation(index) && Number.isFinite(speechEndSeconds);

      // The full language distribution costs whisper-server another encoder
      // pass after the text is done (about 80 ms on a GPU). Only two readers
      // need it: the snap to a spoken language while the language is still
      // open, and a file's language notice.
      const hasSpokenLanguages = normalizeAllowedLanguages(allowedLanguages).length > 0;
      const wantsLanguageProbabilities = () => fileMode || (!lockedLanguage && hasSpokenLanguages);

      const results = [];
      const engineStartedAt = performance.now();
      for (let index = 0; index < chunks.length; index += 1) {
        throwIfCancelled(signal);
        const chunk = chunks[index];
        debugLogger.debug("Submitting whisper-server chunk", {
          chunk: index + 1,
          chunks: chunks.length,
          durationSeconds: Math.round(chunk.durationSeconds),
          sizeBytes: chunk.buffer.length,
          language: lockedLanguage || "auto",
        });
        let result;
        try {
          result = await this._postInference(chunk.buffer, {
            language: lockedLanguage,
            detectLanguage: !lockedLanguage,
            translate,
            initialPrompt,
            chunkIndex: index,
            chunkCount: chunks.length,
            durationSeconds: chunk.durationSeconds,
            fileMode,
            diarize,
            tinydiarize: fileMode && speakerDetection,
            vad,
            longSessionChunk,
            wantSegments: wantsSegments(index),
            languageProbabilities: wantsLanguageProbabilities(),
            signal,
          });
        } catch (error) {
          // A cancel is not a decode failure — retrying it would restart the
          // work the user just stopped.
          if (isCancelledError(error)) throw error;
          if (!fileMode) throw error;
          debugLogger.warn(
            "verbose_json file transcription failed; retrying with json compatibility fallback",
            {
              error: error.message,
              chunk: index + 1,
              chunks: chunks.length,
            }
          );
          result = await this._postInference(chunk.buffer, {
            language: lockedLanguage,
            detectLanguage: !lockedLanguage,
            translate,
            initialPrompt,
            chunkIndex: index,
            chunkCount: chunks.length,
            durationSeconds: chunk.durationSeconds,
            fileMode: false,
            signal,
          });
          if (!Array.isArray(result?.segments) && result?.text) {
            result = {
              ...result,
              segments: [{ start: 0, end: chunk.durationSeconds || 0, text: result.text }],
              verboseJsonFallback: true,
            };
          }
        }
        if (!lockedLanguage) {
          // The speaker told us which languages they speak, so a detection
          // that lands outside that set is known to be wrong before we look
          // at the text. whisper.cpp ships the full probability distribution
          // in the same response, so the corrected answer costs nothing to
          // work out — only the re-decode below costs anything, and only on
          // the recordings that would otherwise have come back in the wrong
          // language.
          const allowedDecision = resolveAllowedLanguage(result, allowedLanguages);
          if (allowedDecision?.changed) {
            debugLogger.info("Detected language is not one the user speaks; re-decoding", {
              detected: result?.language ?? null,
              snappedTo: allowedDecision.language,
              reason: allowedDecision.reason,
              allowedProbability: allowedDecision.probability ?? null,
              detectedProbability: allowedDecision.detectedProbability ?? null,
              chunk: index + 1,
            });
            try {
              result = await this._postInference(chunk.buffer, {
                language: allowedDecision.language,
                translate,
                initialPrompt,
                chunkIndex: index,
                chunkCount: chunks.length,
                durationSeconds: chunk.durationSeconds,
                fileMode,
                diarize,
                tinydiarize: fileMode && speakerDetection,
                vad,
                longSessionChunk,
                wantSegments: wantsSegments(index),
                languageProbabilities: fileMode,
                signal,
              });
            } catch (error) {
              if (isCancelledError(error)) throw error;
              // The first decode already produced usable text. A failed
              // re-decode should cost the user the correction, not the
              // dictation.
              debugLogger.warn("Re-decode in the user's language failed; keeping first result", {
                language: allowedDecision.language,
                error: error.message,
              });
            }
          }

          // Only a chunk that actually produced speech gets to decide. A
          // recording that opens with silence, breathing or keyboard noise
          // would otherwise pin the whole session to whatever the detector
          // guessed off that noise.
          const detected = allowedDecision?.language || resolveLockableLanguage(result);
          if (detected) {
            lockedLanguage = detected;
            debugLogger.info("Locked auto-detected language for remaining audio", {
              language: detected,
              constrainedToSpokenLanguages: !!allowedDecision,
              decidedByChunk: index + 1,
              chunks: chunks.length,
            });
          }
        }

        // A piece inside one call ends at a cut in the middle of the speech,
        // so only the last piece is cleaned. A long dictation's chunk is
        // usually cut at a pause, and its final chunk can be silence the trim
        // empties, so every chunk loses a known credit line at its end. The speech-end
        // rule needs the true end and runs on the final chunk only.
        if (!fileMode && index === chunks.length - 1) {
          const cleaned = cleanDictationTail(result, {
            speechEndSeconds: endsDictation(index) ? speechEndSeconds : null,
            offsetSeconds: chunk.offsetSeconds || 0,
            durationSeconds: chunk.durationSeconds,
          });
          if (cleaned.dropped) {
            debugLogger.info("Removed text Whisper wrote after the speech ended", {
              ...cleaned.dropped,
              chunk: index + 1,
              chunks: chunks.length,
            });
            // The words themselves only at debug level, so a wrong removal
            // can be traced without keeping dictation text in the usual log.
            debugLogger.debug("Text Whisper wrote after the speech ended", {
              removedText: cleaned.removedText,
              chunk: index + 1,
            });
            result = cleaned.result;
          }
        }

        results.push(
          fileMode ? offsetVerboseJsonSegments(result, chunk.offsetSeconds || 0) : result
        );

        if (typeof onProgress === "function") {
          const percentage = Math.round(((index + 1) / chunks.length) * 100);
          onProgress({
            stage: "transcribing",
            percentage,
            chunksTotal: chunks.length,
            chunksCompleted: index + 1,
            audioSeconds,
          });
        }
      }
      if (stageTimings) {
        stageTimings.engineRequestMs = Math.round(performance.now() - engineStartedAt);
        stageTimings.engineChunks = chunks.length;
      }

      // Report the language back only when we were the ones who worked it out.
      // A caller that supplied an explicit language already knows it, and
      // echoing it would let a stale value look like a fresh detection.
      const withDetection = (payload) => ({
        ...payload,
        ...(!explicitLanguage && lockedLanguage ? { detectedLanguage: lockedLanguage } : {}),
        ...(Number.isFinite(detectedSpeechSeconds) ? { detectedSpeechSeconds } : {}),
      });

      if (results.length === 1) return withDetection(results[0]);

      if (fileMode && results.some((result) => Array.isArray(result?.segments))) {
        return withDetection(mergeVerboseJsonResults(results));
      }

      return withDetection({
        text: results
          .map((result) => (typeof result?.text === "string" ? result.text.trim() : ""))
          .filter(Boolean)
          .join(" "),
        chunks: results.length,
      });
    } finally {
      this.activeTranscriptions = Math.max(0, this.activeTranscriptions - 1);
    }
  }

  /**
   * One phrase of a live call: a 16 kHz mono WAV cut where somebody speaks, so
   * the conversion and speech detection that `transcribe` runs are skipped. It
   * uses the settings of a long recording's chunk, which keep one phrase from
   * leaking into the next. With the language "auto" the result says which one
   * was heard, and how likely every other one is.
   */
  async transcribeCallPiece(wavBuffer, { language, durationSeconds } = {}) {
    if (!this.ready || !this.process) {
      throw new Error("whisper-server is not running");
    }
    this.activeTranscriptions += 1;
    this.lastUsedTime = Date.now();
    this.stoppedDueToIdle = false;
    this._scheduleIdleCheck();
    try {
      return await this._postInference(wavBuffer, {
        language,
        durationSeconds,
        longSessionChunk: true,
        detectLanguage: language === "auto",
      });
    } finally {
      this.activeTranscriptions = Math.max(0, this.activeTranscriptions - 1);
    }
  }

  /**
   * Whether a request runs on the graphics card: what the running server said,
   * or which engine would be started when none runs.
   */
  usesGraphicsCard() {
    if (this.ready && this.activeServerBinaryPath) return this.resolveEffectiveEngine() === "cuda";
    return !this.forceCpu && this.isCudaServerBinaryPath(this.getServerBinaryPath());
  }

  async convertToDiarizationWav(audioBuffer, inputFileName = null, options = {}) {
    if (!this.canConvert) {
      throw new Error("FFmpeg not found - required for audio conversion");
    }
    return await this._convertToWav(audioBuffer, inputFileName, {
      channels: 1,
      noiseReduction: options.noiseReduction === true,
    });
  }

  _beginStdoutCapture() {
    this.stdoutCapture = "";
  }

  _endStdoutCapture() {
    const captured = this.stdoutCapture || "";
    this.stdoutCapture = null;
    return captured;
  }

  _attachTinydiarizeMarkers(parsed, stdoutText) {
    if (!parsed || !Array.isArray(parsed.segments) || !stdoutText) return parsed;
    const realtimeSegments = stdoutText
      .split(/\r?\n/)
      .filter((line) => /\[\d{2}:\d{2}:\d{2}\.\d{3}\s+-->/.test(line));

    if (realtimeSegments.length === 0) return parsed;

    const segments = parsed.segments.map((segment, index) => {
      const realtimeLine = realtimeSegments[index] || "";
      if (!/\[\s*SPEAKER_TURN\s*\]/i.test(realtimeLine)) return segment;
      const text = String(segment.text || "");
      return /\[\s*SPEAKER_TURN\s*\]/i.test(text)
        ? segment
        : { ...segment, text: `${text} [SPEAKER_TURN]` };
    });

    return { ...parsed, segments, tdrzRealtimeText: stdoutText };
  }

  _postInference(wavBuffer, options = {}) {
    const {
      language,
      translate,
      initialPrompt,
      chunkIndex = 0,
      chunkCount = 1,
      durationSeconds,
      fileMode = false,
      diarize = false,
      tinydiarize = false,
      vad = false,
      longSessionChunk = false,
      detectLanguage = false,
      wantSegments = false,
      languageProbabilities = true,
      signal,
    } = options;

    // The last gate before the wire. Everything above this is convenience; an
    // unknown code that gets past here kills the server process itself.
    try {
      assertKnownWhisperLanguage(language);
    } catch (error) {
      return Promise.reject(error);
    }
    if (signal?.aborted) return Promise.reject(createCancelledError());
    // Without a request path no server of ours is running, and the port may
    // already belong to another program, so the audio is not sent anywhere.
    const requestPathPrefix = this.requestPathPrefix;
    if (!requestPathPrefix) return Promise.reject(new Error("whisper-server is not running"));

    const form = new FormData();
    const fileName = chunkCount > 1 ? `audio-part-${chunkIndex + 1}.wav` : "audio.wav";

    form.append("file", wavBuffer, { filename: fileName, contentType: "audio/wav" });

    // One value for both the wire and the diagnostic record below, so the
    // record cannot drift from what was actually sent.
    const wireLanguage = language && language !== "auto" ? language : null;
    if (wireLanguage) form.append("language", wireLanguage);
    if (translate) form.append("translate", "true");
    if (initialPrompt) {
      form.append("prompt", initialPrompt);
      // The prompt can hold identifiers from the open file, so only its
      // length goes into the log.
      debugLogger.info("Using custom dictionary prompt", { promptLength: initialPrompt.length });
    }

    // Only verbose_json reliably carries the detected language across
    // whisper.cpp builds — plain json has returned it inconsistently — and
    // only verbose_json carries the segment times that show text Whisper wrote
    // after a dictation's speech had ended. Ask for the richer format only
    // when one of those is needed, so other requests keep the cheaper one.
    const responseFormat = fileMode || detectLanguage || wantSegments ? "verbose_json" : "json";
    form.append("response_format", responseFormat);
    // Sent only where no reader needs the distribution. The text, segments and
    // detected `language` come from the decode itself and do not change.
    const skipLanguageProbabilities = responseFormat === "verbose_json" && !languageProbabilities;
    if (skipLanguageProbabilities) form.append("no_language_probabilities", "true");
    // verbose_json enables token timestamps even for auto-detected dictation;
    // some engines enable them for json too. Their default 60-character wrap
    // can split a word, then output_str adds a newline that our cleanup turns
    // into a space ("ligegy\nldigt" -> "ligegy ldigt"). Apply word wrapping to
    // every request, including long sessions and file compatibility retries.
    form.append("split_on_word", "true");
    if (fileMode) {
      form.append("token_timestamps", "true");
    }

    if (fileMode || longSessionChunk) {
      // Long-form audio is especially prone to Whisper repeating stale context
      // after silence/noise. Keep internal decode windows independent and use
      // conservative non-speech handling so a bad window does not poison the tail.
      form.append("no_context", "true");
      form.append("suppress_nst", "true");
      form.append("temperature", "0.0");
      form.append("temperature_inc", "0.2");
      form.append("no_speech_thold", "0.45");
    }

    for (const [name, enabled] of Object.entries({ diarize, tinydiarize, vad })) {
      if (enabled) form.append(name, "true");
    }

    // Recorded from the same values that were just put on the wire. `language`
    // is null exactly when the field was omitted, which is what auto-detect
    // looks like on this endpoint — the absence is the instruction.
    this._recordInferenceRequest({
      language: wireLanguage,
      detectLanguage: !!detectLanguage,
      translate: !!translate,
      responseFormat,
      languageProbabilities: !skipLanguageProbabilities,
      fileMode: !!fileMode,
      longSessionChunk: !!longSessionChunk,
      durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
      chunkIndex,
      chunkCount,
      port: this.port,
      pid: this.process?.pid ?? null,
      at: Date.now(),
    });

    const timeoutMs = getWhisperRequestTimeoutMs(durationSeconds);

    if (tinydiarize) this._beginStdoutCapture();

    return new Promise((resolve, reject) => {
      const startTime = Date.now();
      // Set before the socket is torn down, so the "error" handler below can
      // tell our own abort apart from the server dying under us. Without it a
      // cancel looks exactly like ECONNRESET and would mark the warm server
      // dead, costing the next dictation a cold start it did not need.
      let cancelled = false;
      let detachAbortListener = () => {};

      const settle = (fn) => (value) => {
        detachAbortListener();
        fn(value);
      };
      const finishWith = settle(resolve);
      const failWith = settle(reject);

      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: this.port,
          path: `${requestPathPrefix}/inference`,
          method: "POST",
          headers: form.getHeaders(),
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
            // whisper-server's 404 body quotes the path it was asked for.
            const shown = res.statusCode === 200 ? data : maskRequestPath(data, requestPathPrefix);
            debugLogger.debug("whisper-server transcription completed", {
              statusCode: res.statusCode,
              elapsed: Date.now() - startTime,
              timeoutMs,
              chunk: chunkIndex + 1,
              chunks: chunkCount,
              responseLength: data.length,
              responsePreview: shown.slice(0, 500),
            });

            if (res.statusCode !== 200) {
              failWith(new Error(`whisper-server returned status ${res.statusCode}: ${shown}`));
              return;
            }

            try {
              let parsed = JSON.parse(data);

              const finish = () => {
                if (tinydiarize) {
                  parsed = this._attachTinydiarizeMarkers(parsed, this._endStdoutCapture());
                }

                this.lastUsedTime = Date.now();
                this.stoppedDueToIdle = false;
                this._scheduleIdleCheck();

                finishWith(parsed);
              };

              // whisper.cpp writes tinydiarize speaker-turn markers to realtime stdout,
              // not to verbose_json. The HTTP response can finish before Node has
              // delivered the final stdout chunk, so give the pipe one tick to flush.
              if (tinydiarize) setTimeout(finish, 1200);
              else finish();
            } catch (e) {
              if (tinydiarize) this._endStdoutCapture();
              failWith(new Error(`Failed to parse whisper-server response: ${e.message}`));
            }
          });
        }
      );

      req.on("error", (error) => {
        if (tinydiarize) this._endStdoutCapture();
        if (cancelled) {
          // We tore this socket down ourselves. Nothing is wrong with the
          // server, so `ready` stays as it was and the next request reuses it.
          failWith(createCancelledError());
          return;
        }
        // Our own local server refusing or resetting the connection means it is
        // not serving any more, whatever `ready` still says. The "close" handler
        // that clears the flag is asynchronous, so without this the very next
        // request is handed to the dead server too and fails for a reason that
        // has nothing to do with it — costing the user a second, valid
        // transcription before the restart path is ever reached.
        if (error.code === "ECONNREFUSED" || error.code === "ECONNRESET") {
          this.ready = false;
        }
        failWith(new Error(`whisper-server request failed: ${error.message}`));
      });
      req.on("timeout", () => {
        if (tinydiarize) this._endStdoutCapture();
        req.destroy();
        failWith(
          new Error(
            `whisper-server request timed out after ${Math.round(timeoutMs / 1000)}s while processing ${Math.round(durationSeconds || 0)}s of audio`
          )
        );
      });

      if (signal) {
        // Destroying the request mid-upload makes the multipart stream fail its
        // next write. That is the intended outcome, but an unhandled "error" on
        // it would take the process down, so it is absorbed here.
        form.on("error", () => {});

        const onAbort = () => {
          cancelled = true;
          if (tinydiarize) this._endStdoutCapture();
          // Stop uploading as well as downloading: on a large file the request
          // body can still be streaming when the user gives up.
          try {
            form.pause();
          } catch {
            // CombinedStream is always pausable; ignore if a future version is not.
          }
          req.destroy();
          // destroy() usually surfaces through the "error" handler above, but a
          // request that has not reached the socket yet emits nothing at all.
          failWith(createCancelledError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        detachAbortListener = () => signal.removeEventListener("abort", onAbort);
      }

      form.pipe(req);
    });
  }

  /**
   * Speech pieces for a file, or null to keep the clock-based split. Only the
   * detector's opinion is optional here: any failure falls back.
   */
  async _planFileSpeechPieces(wavBuffer, signal) {
    const info = parseWavPcmInfo(wavBuffer);
    if (
      info?.audioFormat !== 1 ||
      info.channels !== 1 ||
      info.sampleRate !== 16000 ||
      info.bitsPerSample !== 16
    ) {
      return null;
    }
    try {
      const { detectSpeechRegionsIsolated } = require("./dictationSpeechRunner");
      const detected = await detectSpeechRegionsIsolated(
        wavBuffer.subarray(info.dataOffset, info.dataOffset + info.dataSize),
        { signal }
      );
      if (!detected.available) {
        if (detected.reason !== "cancelled") {
          debugLogger.warn("Speech detection unavailable for file; splitting by time", {
            reason: detected.reason,
          });
        }
        return null;
      }
      const pieces = planSpeechPieces(wavBuffer, detected.regions, {
        maxSeconds: WHISPER_SPEECH_PIECE_SECONDS,
      });
      if (!pieces) {
        debugLogger.info("Speech detector heard nothing in file; sending all audio");
        return null;
      }
      const speechSeconds = pieces.reduce((sum, piece) => sum + piece.durationSeconds, 0);
      debugLogger.info("Transcribing file as speech pieces", {
        pieces: pieces.length,
        speechSeconds: Math.round(speechSeconds),
        fileSeconds: Math.round(info.durationSeconds),
        maxPieceSeconds: WHISPER_SPEECH_PIECE_SECONDS,
      });
      return pieces;
    } catch (error) {
      debugLogger.warn("Speech piece planning failed; splitting by time", {
        error: error.message,
      });
      return null;
    }
  }

  _splitWavIntoTranscriptionChunks(
    wavBuffer,
    { thresholdSeconds = WHISPER_LONG_AUDIO_THRESHOLD_SECONDS } = {}
  ) {
    return splitWavIntoChunks(wavBuffer, {
      chunkSeconds: WHISPER_CHUNK_SECONDS,
      thresholdSeconds,
    });
  }

  async _convertToWav(audioBuffer, inputFileName = null, options = {}) {
    const tempDir = getSafeTempDir();
    const tempId = crypto.randomUUID();
    const inputExtension = resolveTempInputExtension(inputFileName);
    const tempInputPath = path.join(tempDir, `whisper-input-${tempId}${inputExtension}`);
    const tempWavPath = path.join(tempDir, `whisper-output-${tempId}.wav`);
    const tempTrimmedWavPath = path.join(tempDir, `whisper-trimmed-${tempId}.wav`);
    const tempSpeechWavPath = path.join(tempDir, `whisper-speech-${tempId}.wav`);
    const tempBalancedWavPath = path.join(tempDir, `whisper-balanced-${tempId}.wav`);
    const stageTimings = options.stageTimings || null;
    let stageStartedAt = performance.now();
    const endStage = (name) => {
      const now = performance.now();
      if (stageTimings) stageTimings[name] = Math.round(now - stageStartedAt);
      stageStartedAt = now;
    };

    try {
      await fs.promises.writeFile(tempInputPath, audioBuffer);
      await convertToWav(tempInputPath, tempWavPath, {
        sampleRate: 16000,
        channels: options.channels || 1,
        audioFilters: getTranscriptionAudioFilters(options),
      });
      endStage("conversionMs");

      let preparedPath = tempWavPath;
      // Set when the one-run normalise and trim emptied the audio, which the
      // trim pass below would only do again.
      let skipTrim = false;
      if (options.speechCleanup) {
        try {
          const wav = await fs.promises.readFile(tempWavPath);
          const info = parseWavPcmInfo(wav);
          if (
            info?.audioFormat === 1 &&
            info.channels === 1 &&
            info.sampleRate === 16000 &&
            info.bitsPerSample === 16
          ) {
            const { prepareDictationSpeech } = require("./dictationSpeechRunner");
            const prepared = await prepareDictationSpeech(
              wav.subarray(info.dataOffset, info.dataOffset + info.dataSize),
              { signal: options.signal }
            );
            throwIfCancelled(options.signal);
            if (prepared.available) options.onSpeechPrepared?.(prepared);
            if (prepared.available && prepared.mode !== "unchanged") {
              await fs.promises.writeFile(tempSpeechWavPath, createPcm16WavBuffer(prepared.pcm));
              preparedPath = tempSpeechWavPath;
              if (stageTimings) stageTimings.speechMode = prepared.mode;
              debugLogger.debug("Prepared dictation speech", {
                mode: prepared.mode,
                regions: prepared.regions,
                prestarted: prepared.prestarted === true,
                inputSeconds: info.durationSeconds,
                outputSeconds: prepared.pcm.length / 32000,
                speechEndSeconds: Number.isFinite(prepared.speechEndSample)
                  ? prepared.speechEndSample / 16000
                  : null,
              });
              if (prepared.mode === "cleanup") {
                const { NORMALIZATION_FILTER } = require("./dictationSpeech");
                endStage("speechDetectionMs");
                if (options.trimTrailingSilence) {
                  // Normalise and trim in one ffmpeg run, as Parakeet does. The
                  // PCM is the same as two runs give (checked 11 Dec 2026).
                  const merged = await this._normalizeAndTrim(
                    tempSpeechWavPath,
                    tempTrimmedWavPath,
                    NORMALIZATION_FILTER,
                    options
                  );
                  if (merged.audio) {
                    endStage("speechNormalizeMs");
                    return merged.audio;
                  }
                  skipTrim = merged.emptied;
                }
                await convertToWav(tempSpeechWavPath, tempBalancedWavPath, {
                  sampleRate: 16000,
                  channels: 1,
                  audioFilters: [NORMALIZATION_FILTER],
                });
                preparedPath = tempBalancedWavPath;
                endStage("speechNormalizeMs");
              }
            } else if (!prepared.available && prepared.reason !== "cancelled") {
              debugLogger.warn("Speech preparation unavailable; preserving original audio", {
                reason: prepared.reason,
              });
            }
          }
        } catch (error) {
          if (isCancelledError(error)) throw error;
          preparedPath = tempWavPath;
          options.onSpeechPrepared?.({});
          skipTrim = false;
          debugLogger.warn("Speech preparation failed; preserving original audio", {
            error: error.message,
          });
        }
      }

      if (options.speechCleanup && stageTimings?.speechMode !== "cleanup") {
        endStage("speechDetectionMs");
      }

      // Browser MediaRecorder WebM files can contain multiple timestamp clusters.
      // Reversing while decoding that container can discard a cluster, so normalize
      // the complete stream to PCM WAV first and only then trim its trailing silence.
      if (options.trimTrailingSilence && !skipTrim) {
        try {
          await convertToWav(preparedPath, tempTrimmedWavPath, {
            sampleRate: 16000,
            channels: options.channels || 1,
            audioFilters: getTrailingSilenceFilters(),
          });
          const trimmed = await fs.promises.readFile(tempTrimmedWavPath);
          // A recording quieter than the threshold end to end trims away to
          // nothing. Transcribing a quiet recording badly beats transcribing
          // an empty one, so keep the untrimmed audio in that case. Measure the
          // PCM payload, not the file size — FFmpeg still writes a LIST chunk
          // around zero samples, so an empty result is well over a header.
          const trimmedPcmBytes = parseWavPcmInfo(trimmed)?.dataSize ?? 0;
          if (trimmedPcmBytes > 0) {
            return trimmed;
          }
          // A long-session chunk that trims to nothing is a silent stretch in
          // the middle of a dictation. Hand the empty result back so the caller
          // can skip it — transcribing the silence instead produces invented
          // filler like "Thank you." in the middle of the transcript.
          if (options.dropSilentResult) {
            return trimmed;
          }
          debugLogger.warn("Trailing-silence trim emptied the audio; using untrimmed input", {
            trimmedBytes: trimmed.length,
            trimmedPcmBytes,
          });
        } catch (error) {
          debugLogger.warn("Trailing-silence trim failed; using untrimmed input", {
            error: error.message,
          });
        }
      }

      return await fs.promises.readFile(preparedPath);
    } finally {
      // The trim pass, or reading back the prepared audio when there is none.
      endStage("trimMs");
      // The files hold the user's audio, so they are gone before this returns,
      // but side by side rather than one after another.
      await Promise.all(
        [
          tempInputPath,
          tempWavPath,
          tempTrimmedWavPath,
          tempSpeechWavPath,
          tempBalancedWavPath,
        ].map((f) => fs.promises.rm(f, { force: true }).catch(() => {}))
      );
    }
  }

  /**
   * Normalises a cleanup-mode dictation and trims its trailing silence in one
   * ffmpeg run. `audio` is the result to send. Without it the caller takes the
   * two-run path: after a failure as before, and after a trim that emptied the
   * audio with only the normalising run, since the trim would empty it again.
   */
  async _normalizeAndTrim(inputPath, outputPath, normalizationFilter, options) {
    try {
      await convertToWav(inputPath, outputPath, {
        sampleRate: 16000,
        channels: 1,
        audioFilters: [normalizationFilter, ...getTrailingSilenceFilters()],
      });
      const trimmed = await fs.promises.readFile(outputPath);
      // Measure the PCM payload, not the file: FFmpeg writes a LIST chunk
      // around zero samples too.
      const trimmedPcmBytes = parseWavPcmInfo(trimmed)?.dataSize ?? 0;
      if (trimmedPcmBytes > 0 || options.dropSilentResult) return { audio: trimmed };
      debugLogger.warn("Trailing-silence trim emptied the audio; using untrimmed input", {
        trimmedBytes: trimmed.length,
        trimmedPcmBytes,
      });
      return { audio: null, emptied: true };
    } catch (error) {
      if (isCancelledError(error)) throw error;
      debugLogger.warn("Normalise-and-trim failed; normalising and trimming separately", {
        error: error.message,
      });
      return { audio: null, emptied: false };
    }
  }

  /**
   * @param {{ cancelStartup?: boolean }} [options] cancelStartup also ends a
   *   start in progress, which then spawns nothing more and rejects with
   *   WHISPER_START_CANCELLED. The app's quit asks for it. A stop for a
   *   restart (settings, idle) leaves it off, and a start it kills fails as a
   *   dying engine as before.
   */
  async stop({ cancelStartup = false } = {}) {
    if (cancelStartup) this.startupCancels += 1;
    this.stopHealthCheck();
    this._clearIdleCheck();

    if (!this.process) {
      this.ready = false;
      this.requestPathPrefix = null;
      return;
    }

    debugLogger.debug("Stopping whisper-server");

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
      debugLogger.error("Error stopping whisper-server", { error: error.message });
    }

    this.process = null;
    this.ready = false;
    this.restartPendingForSettings = false;
    this.port = null;
    this.requestPathPrefix = null;
    this.modelPath = null;
    this.loadedModelPath = null;
    this.activeServerBinaryPath = null;
    this.observedBackend = null;
    this.lastUsedTime = 0;
  }

  /** Keep a bounded tail of what was asked of the engine, newest last. */
  _recordInferenceRequest(entry) {
    this.recentInferenceRequests.push(entry);
    if (this.recentInferenceRequests.length > INFERENCE_REQUEST_LOG_LIMIT) {
      this.recentInferenceRequests.splice(
        0,
        this.recentInferenceRequests.length - INFERENCE_REQUEST_LOG_LIMIT
      );
    }
  }

  /**
   * The command line the current (or most recent) whisper-server was launched
   * with, copied so a caller cannot edit the record.
   *
   * Note what this does NOT answer: the `--language` flag here is the server's
   * startup default and stays fixed for the life of the process. The language a
   * given decode ran in travels on the /inference request instead — read
   * getRecentInferenceRequests() for that.
   */
  getLastSpawn() {
    if (!this.lastSpawn) return null;
    return { ...this.lastSpawn, args: [...this.lastSpawn.args] };
  }

  /** The tail of the /inference requests actually sent, oldest first. */
  getRecentInferenceRequests() {
    return this.recentInferenceRequests.map((entry) => ({ ...entry }));
  }

  getStatus() {
    const activeModelPath = this.loadedModelPath || this.modelPath;
    return {
      available: this.isAvailable(),
      running: this.ready && this.process !== null,
      port: this.port,
      modelPath: activeModelPath,
      modelName: activeModelPath
        ? path.basename(activeModelPath, ".bin").replace("ggml-", "")
        : null,
      forceCpu: this.forceCpu,
      activeServerBinaryPath: this.activeServerBinaryPath,
      // Same source of truth as getEngineStatus().effectiveEngine, so the two
      // cannot tell different stories about the same running process.
      activeEngine: this.activeServerBinaryPath
        ? this.resolveEffectiveEngine() === "cuda"
          ? "gpu"
          : "cpu"
        : null,
    };
  }

  /**
   * Rich engine status for UI and debugging.
   * Separates desired mode from effective engine and exposes fallback state.
   */
  getEngineStatus() {
    const base = this.getStatus();
    // What the server said it loaded beats what the binary is called. The name
    // records which build was launched, which is a different question, and the
    // two disagree in both directions: a CPU-named build finds a CUDA runtime
    // sitting beside it, or a CUDA-named build starts fine and then falls back
    // to the CPU because the driver refused it.
    const effectiveEngine = this.activeServerBinaryPath
      ? this.resolveEffectiveEngine()
      : this.ready
        ? "unknown"
        : "stopped";
    return {
      ...base,
      desiredMode: this.forceCpu ? "cpu" : "gpu",
      effectiveEngine,
      fallback: {
        // Only show fallback when user wants GPU but effective engine is NOT CUDA.
        // Check actual running binary, not just the sticky flag.
        active: !this.forceCpu && effectiveEngine !== "cuda" && this.cudaDisabledForSession,
        reason: this.cudaDisabledForSession ? "cuda_startup_failure" : null,
        since: this._cudaDisabledAt || null,
        failureCount: this._cudaFailureCount,
        nextRetryAt: this.getNextCudaRetryAt(),
        diagnostic: this._lastCudaStartupFailure,
      },
      transition: this.startupPromise
        ? "starting"
        : this.activeTranscriptions > 0
          ? "transcribing"
          : this.ready
            ? "idle"
            : "stopped",
      activeTranscriptions: this.activeTranscriptions,
      stoppedDueToIdle: this.stoppedDueToIdle || false,
    };
  }
}

WhisperServerManager.getTranscriptionAudioFilters = getTranscriptionAudioFilters;
WhisperServerManager.getTrailingSilenceFilters = getTrailingSilenceFilters;

module.exports = WhisperServerManager;
// Exported for tests: the parser is the whole of the compute-mode claim, so it
// is pinned against output captured from the real binary.
module.exports.detectServerBackend = detectServerBackend;
// Cancellation is a contract between three layers (server manager, whisper
// manager, IPC), so the predicate that identifies it lives in one place.
module.exports.isCancelledError = isCancelledError;
module.exports.createCancelledError = createCancelledError;
module.exports.WHISPER_BUSY_WITH_FILE = WHISPER_BUSY_WITH_FILE;
module.exports.WHISPER_START_CANCELLED = WHISPER_START_CANCELLED;
