/**
 * WindowsKeyManager - Handles key up/down detection for Push-to-Talk on Windows
 *
 * Uses a native Windows keyboard hook to detect when specific keys are
 * pressed and released, enabling Push-to-Talk functionality.
 */

const { spawn } = require("child_process");
const path = require("path");
const EventEmitter = require("events");
const fs = require("fs");
const debugLogger = require("./debugLogger");

// windows-key-listener.exe exits with 2 for a hotkey naming a key it does not know.
const LISTENER_EXIT_BAD_HOTKEY = 2;

// A listener that crashes is started again this many times before the user is
// told. Most crashes are one-off; a listener that keeps dying is not.
const MAX_LISTENER_RESTARTS = 2;
const LISTENER_RESTART_DELAY_MS = 500;
// A listener that has run this long has recovered; a later crash gets fresh restarts.
const LISTENER_STABLE_MS = 60_000;
// The listener prints HEARTBEAT once a second from its hook's thread. Silence
// this long after the first one means that thread stopped answering, and with
// it the hook, so the listener is started again.
const LISTENER_SILENCE_LIMIT_MS = 5_000;
const LISTENER_WATCHDOG_INTERVAL_MS = 1_000;

const isDiagFlagEnabled = (name) => {
  const raw = String(process.env[name] || "")
    .trim()
    .toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
};

function normalizeForWindowsListener(key) {
  if (!key || typeof key !== "string") return key;
  const parts = key.split("+").map((part) => part.trim());
  const base = parts.pop();
  const normalizedBase = base === "½" || base === "`" ? "Backquote" : base;
  return [...parts, normalizedBase].filter(Boolean).join("+");
}

class WindowsKeyManager extends EventEmitter {
  constructor() {
    super();
    this.process = null;
    this.isSupported = process.platform === "win32";
    this.hasReportedError = false;
    this.currentKey = null;
    this.isReady = false;
    this.isStopping = false;
    this.restartCount = 0;
    this.restartDelayMs = LISTENER_RESTART_DELAY_MS;
    this.stableAfterMs = LISTENER_STABLE_MS;
    this._restartTimer = null;
    this._stableTimer = null;
    this.silenceLimitMs = LISTENER_SILENCE_LIMIT_MS;
    this.watchdogIntervalMs = LISTENER_WATCHDOG_INTERVAL_MS;
    this._watchdog = null;
    this._lastOutputAt = 0;
  }

  /**
   * Start listening for the specified key
   * @param {string} key - The key to listen for (e.g., "`", "F8", "F11", "CommandOrControl+F11")
   * @param {{ isRestart?: boolean }} [options] isRestart: this start replaces a
   *   listener that crashed, so it keeps counting restarts.
   */
  start(key = "`", { isRestart = false } = {}) {
    if (!this.isSupported) {
      return;
    }

    if (!isRestart) {
      this._clearRestartTimers();
      this.restartCount = 0;
    }

    if (isDiagFlagEnabled("PRIVATETRANSCRIBE_DIAG_DISABLE_WINDOWS_KEY_LISTENER")) {
      debugLogger.warn("[Diagnostics] Windows native key listener start skipped");
      this.stop();
      return;
    }

    // If already running with the same key, do nothing
    if (this.process && this.currentKey === key) {
      return;
    }

    // Stop any existing listener
    this.stop();

    const listenerPath = this.resolveListenerBinary();
    if (!listenerPath) {
      // Binary not found - this is OK, Push-to-Talk will use fallback mode
      this.emit("unavailable", new Error("Windows key listener binary not found"));
      return;
    }

    const listenerKey = normalizeForWindowsListener(key);

    this.hasReportedError = false;
    this.isReady = false;
    this.isStopping = false;
    this.currentKey = key;

    debugLogger.debug("[WindowsKeyManager] Starting key listener", {
      key,
      listenerKey,
      binaryPath: listenerPath,
    });

    try {
      const child = spawn(listenerPath, [listenerKey], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      this.process = child;
    } catch (error) {
      debugLogger.error("[WindowsKeyManager] Failed to spawn process", { error: error.message });
      this.reportError(Object.assign(error, { reason: "failed_to_start" }));
      return;
    }

    const listenerProcess = this.process;
    listenerProcess.stdout.setEncoding("utf8");
    listenerProcess.stdout.on("data", (chunk) => {
      if (this.process === listenerProcess) this._lastOutputAt = Date.now();
      chunk
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .forEach((line) => {
          if (line === "READY") {
            debugLogger.debug("[WindowsKeyManager] Listener ready", { key });
            this.isReady = true;
            this._markStableLater(listenerProcess);
            this.emit("ready");
          } else if (line === "KEY_DOWN") {
            debugLogger.debug("[WindowsKeyManager] KEY_DOWN detected", { key });
            this.emit("key-down", key);
          } else if (line === "KEY_UP") {
            debugLogger.debug("[WindowsKeyManager] KEY_UP detected", { key });
            this.emit("key-up", key);
          } else if (line === "KEY_CANCEL") {
            debugLogger.debug("[WindowsKeyManager] KEY_CANCEL detected", { key });
            this.emit("key-cancel", key);
          } else if (line === "KEY_LOST") {
            // The key's release never reached the hook: the PC locked or a
            // secure prompt took the desktop while it was held. Nothing that
            // press started may be pasted into whatever is in front now.
            debugLogger.warn(
              "[WindowsKeyManager] The dictation key's release was never seen (locked PC or a secure prompt); dropping the press",
              { key }
            );
            this.emit("key-cancel", key);
          } else if (line === "HEARTBEAT") {
            // The first one arms the watchdog. A listener built before
            // heartbeats existed never sends one, so it is never judged silent.
            if (!this._watchdog && this.process === listenerProcess) {
              this._startWatchdog(listenerProcess, key);
            }
          } else if (line === "REHOOKED") {
            debugLogger.warn(
              "[WindowsKeyManager] Windows may have removed the keyboard hook; the listener installed it again",
              { key }
            );
          } else {
            // Log unknown output at debug level (could be native binary's stderr info)
            debugLogger.debug("[WindowsKeyManager] Unknown output", { line });
          }
        });
    });

    listenerProcess.stderr.setEncoding("utf8");
    listenerProcess.stderr.on("data", (data) => {
      const message = data.toString().trim();
      if (message.length > 0) {
        // Native binary logs to stderr for info messages, don't treat as error.
        // A refused hotkey is the exception: it says why just before exiting.
        if (message.includes("Error:")) {
          debugLogger.warn("[WindowsKeyManager] Native stderr", { message });
        } else {
          debugLogger.debug("[WindowsKeyManager] Native stderr", { message });
        }
      }
    });

    listenerProcess.on("error", (error) => {
      if (this.process !== listenerProcess) {
        return;
      }
      // Windows could not run the program at all, for example because an
      // antivirus removed it. Nothing was restarted.
      this.reportError(Object.assign(error, { reason: "failed_to_start" }));
      this.process = null;
    });

    listenerProcess.on("exit", (code, signal) => {
      const isCurrentProcess = this.process === listenerProcess;
      if (isCurrentProcess) {
        this._stopWatchdog();
        this.process = null;
        this.isReady = false;
        this.currentKey = null;
        this.emit("stopped");
      }

      const isExpectedStop = signal === "SIGTERM" || signal === "SIGINT";
      if (!isExpectedStop && code !== 0 && isCurrentProcess) {
        if (code === LISTENER_EXIT_BAD_HOTKEY) {
          // Starting it again would refuse the same hotkey again.
          this.reportError(
            Object.assign(new Error(`Windows key listener cannot watch the hotkey "${key}"`), {
              reason: "bad_hotkey",
            })
          );
        } else if (this.restartCount < MAX_LISTENER_RESTARTS) {
          this._scheduleRestart(key, code, signal);
        } else {
          this.reportError(
            Object.assign(
              new Error(
                `Windows key listener exited with code ${code ?? "null"} signal ${signal ?? "null"}`
              ),
              { reason: "crashed", restarts: this.restartCount }
            )
          );
        }
      }
      if (isCurrentProcess) {
        this.isStopping = false;
      }
    });
  }

  _scheduleRestart(key, code, signal, why = "crashed") {
    this.restartCount += 1;
    debugLogger.warn(`[WindowsKeyManager] Listener ${why}; starting it again`, {
      code,
      signal,
      attempt: this.restartCount,
      maxRestarts: MAX_LISTENER_RESTARTS,
    });
    this._clearRestartTimers();
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      // stop() or a new start() since the crash decides what runs instead.
      if (this.process || this.currentKey) return;
      this.start(key, { isRestart: true });
    }, this.restartDelayMs);
  }

  /**
   * Restarts a listener that stopped printing, heartbeats included. A check that
   * itself ran late means this process slept or was busy, not the listener, so
   * it starts the count again. Silence is confirmed on a second check, so output
   * already waiting in the pipe is read first.
   */
  _startWatchdog(listenerProcess, key) {
    this._stopWatchdog();
    let lastCheckAt = Date.now();
    let silenceSeen = false;
    this._lastOutputAt = lastCheckAt;
    this._watchdog = setInterval(() => {
      if (this.process !== listenerProcess) {
        this._stopWatchdog();
        return;
      }
      const now = Date.now();
      const checkWasLate = now - lastCheckAt > this.watchdogIntervalMs * 2.5;
      lastCheckAt = now;
      if (checkWasLate) {
        this._lastOutputAt = now;
        silenceSeen = false;
        return;
      }
      const silentMs = now - this._lastOutputAt;
      if (silentMs < this.silenceLimitMs) {
        silenceSeen = false;
        return;
      }
      if (!silenceSeen) {
        silenceSeen = true;
        return;
      }
      this._restartSilentListener(listenerProcess, key, silentMs);
    }, this.watchdogIntervalMs);
    this._watchdog.unref?.();
  }

  _stopWatchdog() {
    if (this._watchdog) {
      clearInterval(this._watchdog);
      this._watchdog = null;
    }
  }

  _restartSilentListener(listenerProcess, key, silentMs) {
    debugLogger.warn("[WindowsKeyManager] Listener stopped answering", { key, silentMs });
    this._stopWatchdog();
    this.process = null;
    this.isReady = false;
    this.currentKey = null;
    try {
      listenerProcess.kill();
    } catch {
      // Already gone.
    }
    this.emit("stopped");
    if (this.restartCount < MAX_LISTENER_RESTARTS) {
      this._scheduleRestart(key, null, null, "stopped answering");
    } else {
      this.reportError(
        Object.assign(new Error("Windows key listener stopped answering"), {
          reason: "crashed",
          restarts: this.restartCount,
        })
      );
    }
  }

  _markStableLater(listenerProcess) {
    if (this._stableTimer) clearTimeout(this._stableTimer);
    this._stableTimer = setTimeout(() => {
      this._stableTimer = null;
      if (this.process === listenerProcess) this.restartCount = 0;
    }, this.stableAfterMs);
    this._stableTimer.unref?.();
  }

  _clearRestartTimers() {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
    if (this._stableTimer) {
      clearTimeout(this._stableTimer);
      this._stableTimer = null;
    }
  }

  /**
   * Stop the key listener
   */
  stop() {
    this._clearRestartTimers();
    this._stopWatchdog();
    const wasListening = Boolean(this.process || this.isReady || this.currentKey);
    if (this.process) {
      debugLogger.debug("[WindowsKeyManager] Stopping key listener");
      this.isStopping = true;
      try {
        this.process.kill();
      } catch {
        // Ignore kill errors
      }
      this.process = null;
    }
    this.isReady = false;
    this.currentKey = null;
    if (wasListening) {
      this.emit("stopped");
    }
  }

  /**
   * Check if the listener is available and ready
   */
  isAvailable() {
    return this.resolveListenerBinary() !== null;
  }

  isListening() {
    return Boolean(this.process || this.isReady);
  }

  /**
   * Report an error (only once per session to avoid log spam)
   */
  reportError(error) {
    if (this.hasReportedError) {
      return;
    }
    this.hasReportedError = true;
    this._stopWatchdog();

    if (this.process) {
      try {
        this.process.kill();
      } catch {
        // Ignore
      } finally {
        this.process = null;
      }
    }

    debugLogger.warn("[WindowsKeyManager] Error occurred", { error: error.message });
    this.emit("error", error);
  }

  /**
   * Find the listener binary in various possible locations
   */
  resolveListenerBinary() {
    const binaryName = "windows-key-listener.exe";
    const candidates = new Set([
      path.join(__dirname, "..", "..", "resources", "bin", binaryName),
      path.join(__dirname, "..", "..", "resources", binaryName),
    ]);

    if (process.resourcesPath) {
      [
        path.join(process.resourcesPath, binaryName),
        path.join(process.resourcesPath, "bin", binaryName),
        path.join(process.resourcesPath, "resources", binaryName),
        path.join(process.resourcesPath, "resources", "bin", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", binaryName),
        path.join(process.resourcesPath, "app.asar.unpacked", "resources", "bin", binaryName),
      ].forEach((candidate) => candidates.add(candidate));
    }

    const candidatePaths = [...candidates];

    for (const candidate of candidatePaths) {
      try {
        const stats = fs.statSync(candidate);
        if (stats.isFile()) {
          return candidate;
        }
      } catch {
        continue;
      }
    }

    return null;
  }
}

module.exports = WindowsKeyManager;
