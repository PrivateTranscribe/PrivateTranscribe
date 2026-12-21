"use strict";

/**
 * MicWatcher - tracks which voice apps are live on the microphone.
 *
 * Runs windows-mic-watch.exe, which prints a JSON line whenever the set of
 * microphone capture sessions changes, and turns that into "which known voice
 * apps are in a call right now".
 *
 * Everything here fails quiet. If the helper is missing, crashes, or prints
 * something unreadable, the answer is "no voice app detected", which makes
 * auto-mute do nothing. Dictation must never depend on this working.
 */

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const EventEmitter = require("events");
const debugLogger = require("./debugLogger");
const { findActiveVoiceApps, parseMicWatchLine } = require("./voiceApps");

const MIC_WATCH_EXECUTABLE = "windows-mic-watch.exe";
const DEFAULT_POLL_MS = 1000;
const RESTART_DELAY_MS = 5000;
const MAX_RESTARTS = 5;
const VOICE_MUTE_OWNER = "voice-mute";

/**
 * Candidate locations for the compiled helper, in priority order: the packaged
 * resources directory first, then the two development layouts.
 */
function getMicWatchExecutablePaths({
  resourcesPath = process.resourcesPath,
  cwd = process.cwd(),
  helpersDir = __dirname,
} = {}) {
  const candidates = [];
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "bin", MIC_WATCH_EXECUTABLE));
  }
  candidates.push(
    path.join(helpersDir, "..", "..", "resources", "bin", MIC_WATCH_EXECUTABLE),
    path.join(cwd, "resources", "bin", MIC_WATCH_EXECUTABLE)
  );
  return [...new Set(candidates.map((candidate) => path.resolve(candidate)))];
}

function resolveMicWatchExecutable(options = {}) {
  const { existsSync = fs.existsSync, ...pathOptions } = options;
  const found = getMicWatchExecutablePaths(pathOptions).find((candidate) => {
    try {
      return existsSync(candidate);
    } catch {
      return false;
    }
  });
  return found || null;
}

class MicWatcher extends EventEmitter {
  /**
   * `spawn` and `resolveExecutable` are injectable because vitest cannot mock a
   * require inside src/helpers.
   */
  constructor({ spawn: spawnHelper = spawn, resolveExecutable = resolveMicWatchExecutable } = {}) {
    super();
    this._spawn = spawnHelper;
    this._resolveExecutable = resolveExecutable;
    this.isSupported = process.platform === "win32";
    this.process = null;
    this.buffer = "";
    this.sessions = [];
    this.activeApps = [];
    this.restartCount = 0;
    this.restartTimer = null;
    this.isStopping = false;
    // The helper kept exiting and was given up on; nothing starts it again.
    this.gaveUp = false;
    // Session lists the helper has printed since it last started.
    this.readings = 0;
    // Who needs the helper. It stops when the last of them is done with it.
    this._owners = new Set();
  }

  /**
   * Starts the helper at launch for someone who turned on muting a call while
   * dictating. The setting lives in the page's localStorage, so it is read from
   * a loaded window. When it cannot be read, the helper starts anyway, as it
   * did for everyone before: a call that is not muted is worse than a helper
   * that polls. For everyone with the setting off, the helper, which walks the
   * audio sessions once a second, does not run until setEnabled(true).
   *
   * @param {{ executeJavaScript(code: string): Promise<unknown> } | null | undefined} webContents
   * @returns {Promise<boolean>} whether the helper was started.
   */
  async startIfVoiceMuteOn(webContents) {
    if (!this.isSupported) return false;
    let isOn = true;
    try {
      if (!webContents) throw new Error("no window to read the setting from");
      isOn =
        (await webContents.executeJavaScript(
          `localStorage.getItem("muteVoiceCallOnRecord") === "true"`
        )) === true;
    } catch (error) {
      debugLogger.debug("micWatcher: could not read the voice mute setting; starting anyway", {
        error: error?.message || String(error),
      });
    }
    if (!isOn) {
      debugLogger.debug("micWatcher: not started, muting a call while dictating is off");
      return false;
    }
    this._owners.add(VOICE_MUTE_OWNER);
    this.ensureStarted();
    return true;
  }

  /**
   * Follows a setting while the app runs: on starts the helper at once, and
   * a helper given up on gets a fresh try; off stops it, and nothing starts it
   * again until the setting is back on.
   *
   * Muting a call and writing one down both need the helper, so each turns it
   * on and off under its own name and it runs while one of them wants it.
   */
  setEnabled(enabled, owner = VOICE_MUTE_OWNER) {
    if (!this.isSupported) return;
    if (enabled) {
      this._owners.add(owner);
      this.isStopping = false;
      this.gaveUp = false;
      this.restartCount = 0;
      this.ensureStarted();
    } else {
      this._owners.delete(owner);
      if (this._owners.size === 0) this.stop();
    }
  }

  /** Starts the helper unless it runs, is restarting, was stopped or was given up on. */
  ensureStarted() {
    if (this.process || this.restartTimer || this.isStopping || this.gaveUp) return;
    this.start();
  }

  /**
   * Starts the helper when needed, then resolves once it has printed a
   * session list, or after timeoutMs. A call check right after the helper
   * started would otherwise read "no call" before the helper had looked.
   */
  whenFirstReading(timeoutMs = 1500) {
    try {
      this.ensureStarted();
    } catch (error) {
      debugLogger.debug("micWatcher: could not start the helper", { error: error?.message });
    }
    if (this.readings > 0 || !this.process) return Promise.resolve(this.readings > 0);
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        this.off("reading", onReading);
        resolve(value);
      };
      const onReading = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.on("reading", onReading);
    });
  }

  /**
   * True once the helper has reported at least one session list. Until then
   * "no active voice app" means "we do not know yet", so callers that care
   * about the difference should check this.
   */
  hasReading() {
    return this.sessions.length > 0 || this.activeApps.length > 0 || this.process !== null;
  }

  /** The voice apps in a call now. Asking starts the helper if it is not running. */
  getActiveApps() {
    this.ensureStarted();
    return this.activeApps;
  }

  start(pollMs = DEFAULT_POLL_MS) {
    if (!this.isSupported || this.process) {
      return false;
    }

    const executable = this._resolveExecutable();
    if (!executable) {
      debugLogger.debug("micWatcher: helper not found, voice-call detection disabled");
      return false;
    }

    this.isStopping = false;
    this.readings = 0;
    this.buffer = "";

    let child;
    try {
      child = this._spawn(executable, [`--poll=${pollMs}`], { windowsHide: true });
    } catch (error) {
      debugLogger.warn("micWatcher: failed to spawn helper", { error: error.message });
      this.process = null;
      return false;
    }
    this.process = child;

    // Output and exit count only from the helper running now. A helper that
    // was stopped can still close after its successor started; taken as the
    // current one, its close dropped the successor and started a third.
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (this.process === child) this._consume(chunk);
    });
    child.on("error", (error) => {
      debugLogger.warn("micWatcher: helper error", { error: error.message });
    });
    child.on("close", (code) => {
      if (this.process === child) this._handleClose(code);
    });

    debugLogger.debug("micWatcher: started", { executable, pollMs });
    return true;
  }

  stop() {
    this.isStopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.process) {
      try {
        this.process.kill();
      } catch {
        // Already gone.
      }
      this.process = null;
    }
    this.buffer = "";
    this._update([]);
  }

  _consume(chunk) {
    this.buffer += chunk;
    // The helper writes one JSON object per line. Keep any trailing partial
    // line for the next chunk.
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() || "";

    for (const line of lines) {
      const sessions = parseMicWatchLine(line);
      if (sessions === null) continue;
      this.readings += 1;
      this._update(sessions);
      this.emit("reading");
    }
  }

  _update(sessions) {
    const activeApps = findActiveVoiceApps(sessions);
    const changed =
      JSON.stringify(activeApps) !== JSON.stringify(this.activeApps) ||
      sessions.length !== this.sessions.length;

    this.sessions = sessions;
    this.activeApps = activeApps;

    if (changed) {
      this.emit("change", { sessions, activeApps });
    }
  }

  _handleClose(code) {
    this.process = null;

    if (this.isStopping) {
      return;
    }

    // The helper is a loop that should not exit on its own. If it does, retry a
    // bounded number of times and then give up quietly rather than respawning
    // forever against a broken audio stack.
    if (this.restartCount >= MAX_RESTARTS) {
      debugLogger.warn("micWatcher: helper keeps exiting, giving up", { code });
      this.gaveUp = true;
      this._update([]);
      return;
    }

    this.restartCount += 1;
    debugLogger.debug("micWatcher: helper exited, restarting", {
      code,
      attempt: this.restartCount,
    });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.start();
    }, RESTART_DELAY_MS);
  }
}

module.exports = new MicWatcher();
module.exports.MicWatcher = MicWatcher;
module.exports.getMicWatchExecutablePaths = getMicWatchExecutablePaths;
module.exports.resolveMicWatchExecutable = resolveMicWatchExecutable;
