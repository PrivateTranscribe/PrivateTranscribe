"use strict";

/**
 * AppAudioCapture - the sound one app plays, as 16 kHz mono 16-bit PCM.
 *
 * Runs windows-app-audio.exe, which asks Windows for a copy of that app's sound
 * (and no other app's). Emits:
 *
 *   "started" { pid }     the copy is running
 *   "whole-output"        Windows keeps this app's sound out of such a copy, so
 *                         from here on it is all sound on the same output device
 *   "data"    Buffer      PCM, at a steady rate even while the app is quiet
 *   "ended"   { reason }  the app closed, or stop() was called
 *   "failed"  { step, code }  it never started, or it broke
 *
 * Exactly one of "ended" and "failed" is emitted, once, and nothing follows it.
 */

const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const EventEmitter = require("events");
const debugLogger = require("./debugLogger");

const APP_AUDIO_EXECUTABLE = "windows-app-audio.exe";
const STOP_GRACE_MS = 1000;

function getAppAudioExecutablePaths({
  resourcesPath = process.resourcesPath,
  cwd = process.cwd(),
  helpersDir = __dirname,
} = {}) {
  const candidates = [];
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "bin", APP_AUDIO_EXECUTABLE));
  }
  candidates.push(
    path.join(helpersDir, "..", "..", "resources", "bin", APP_AUDIO_EXECUTABLE),
    path.join(cwd, "resources", "bin", APP_AUDIO_EXECUTABLE)
  );
  return [...new Set(candidates.map((candidate) => path.resolve(candidate)))];
}

function resolveAppAudioExecutable(options = {}) {
  const { existsSync = fs.existsSync, ...pathOptions } = options;
  return getAppAudioExecutablePaths(pathOptions).find((candidate) => existsSync(candidate)) || null;
}

class AppAudioCapture extends EventEmitter {
  /** `spawn` and `resolveExecutable` are injectable for tests. */
  constructor({
    spawn: spawnHelper = spawn,
    resolveExecutable = resolveAppAudioExecutable,
    logger = debugLogger,
  } = {}) {
    super();
    this._spawn = spawnHelper;
    this._resolveExecutable = resolveExecutable;
    this.logger = logger;
    this.process = null;
    this._finished = false;
    this._stopping = false;
    this._statusText = "";
    this._lastStatus = null;
    // PCM arrives in pipe-sized pieces that can split a sample in two.
    this._oddByte = null;
  }

  /** @param {{ pid: number }} target a process of the app to listen to */
  start({ pid }) {
    const executable = this._resolveExecutable();
    if (!executable) {
      queueMicrotask(() => this._finish("failed", { step: "helper", code: "missing" }));
      return;
    }
    let child;
    try {
      child = this._spawn(executable, [`--pid=${pid}`], { windowsHide: true });
    } catch (error) {
      queueMicrotask(() => this._finish("failed", { step: "spawn", code: error.code || "error" }));
      return;
    }
    this.process = child;
    child.stdin?.on?.("error", () => {});
    child.stdout.on("data", (chunk) => this._onPcm(chunk));
    child.stderr.setEncoding?.("utf8");
    child.stderr.on("data", (chunk) => this._onStatus(String(chunk)));
    child.on("error", (error) => {
      this._finish("failed", { step: "spawn", code: error.code || "error" });
    });
    child.on("close", (code) => this._onClose(code));
  }

  /** Lets the helper stop by itself, and ends it if it does not. */
  stop() {
    const child = this.process;
    if (!child || this._stopping) return;
    this._stopping = true;
    try {
      child.stdin.end();
    } catch {
      // Already gone.
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }, STOP_GRACE_MS);
    timer.unref?.();
    child.once("close", () => clearTimeout(timer));
  }

  _onPcm(chunk) {
    if (this._finished) return;
    let pcm = chunk;
    if (this._oddByte) {
      pcm = Buffer.concat([this._oddByte, chunk]);
      this._oddByte = null;
    }
    if (pcm.length % 2) {
      this._oddByte = Buffer.from(pcm.subarray(pcm.length - 1));
      pcm = pcm.subarray(0, pcm.length - 1);
    }
    if (pcm.length) this.emit("data", pcm);
  }

  _onStatus(text) {
    this._statusText += text;
    const lines = this._statusText.split("\n");
    this._statusText = lines.pop() || "";
    for (const line of lines) {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message?.event === "started") this.emit("started", { pid: message.pid });
      else if (message?.event === "whole-output") this.emit("whole-output");
      else this._lastStatus = message;
    }
  }

  // The helper says why it stops on stderr, and its last sound may still be in
  // the pipe by then, so the reason is acted on once both streams are done.
  _onClose(code) {
    this.process = null;
    const last = this._lastStatus;
    if (this._stopping) this._finish("ended", { reason: "stopped" });
    else if (last?.event === "ended") this._finish("ended", { reason: last.reason });
    else {
      this._finish("failed", { step: last?.step || "exit", code: last?.code || String(code) });
    }
  }

  _finish(event, detail) {
    if (this._finished) return;
    this._finished = true;
    this.logger.debug("App audio capture finished", { event, ...detail });
    this.emit(event, detail);
  }
}

module.exports = { AppAudioCapture, resolveAppAudioExecutable, getAppAudioExecutablePaths };
