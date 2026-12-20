"use strict";

/**
 * CallSpeech - the main-process face of callSpeechHost.js. Feed it both sides
 * of a call and it emits "speech" { track, start, end } for every phrase.
 *
 * A crashed detector is replaced and the call goes on; only the phrase it was
 * in the middle of is lost. One that keeps crashing emits "broken" and stops.
 */

const path = require("path");
const EventEmitter = require("events");
const debugLogger = require("./debugLogger");
const { resolveSpeechModelPath } = require("./dictationSpeechRunner");

const MAX_RESTARTS = 3;
const FLUSH_TIMEOUT_MS = 10_000;

function createCallSpeechProcess() {
  const hostPath = path.join(__dirname, "callSpeechHost.js");
  if (process.versions.electron) {
    return require("electron").utilityProcess.fork(hostPath, [], {
      serviceName: "PrivateTranscribe Call Speech",
      stdio: "ignore",
    });
  }
  const child = require("child_process").fork(hostPath, ["--call-speech-host"], {
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  child.postMessage = (message) => child.send(message);
  return child;
}

class CallSpeech extends EventEmitter {
  /** `createProcess` is a test seam. */
  constructor({
    createProcess = createCallSpeechProcess,
    modelPath = resolveSpeechModelPath(),
    logger = debugLogger,
  } = {}) {
    super();
    this._createProcess = createProcess;
    this._modelPath = modelPath;
    this.logger = logger;
    this._child = null;
    this._restarts = 0;
    this._flushes = new Map();
    this._nextFlush = 1;
    this._closed = false;
  }

  start() {
    if (!this._modelPath) {
      queueMicrotask(() => this._giveUp("model-missing"));
      return;
    }
    this._spawn();
  }

  /** Sound of one side, starting at sample `at` of the call. */
  feed(track, at, pcm) {
    this._post({ op: "audio", track, at, pcm: Uint8Array.from(pcm) });
  }

  /** Sound is missing on this side: end its phrase before the next feed(). */
  cut(track) {
    this._post({ op: "cut", track });
  }

  /** Resolves once every phrase spoken so far has been emitted. */
  flush() {
    if (!this._child) return Promise.resolve();
    const id = this._nextFlush++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this._settleFlush(id), FLUSH_TIMEOUT_MS);
      this._flushes.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
      this._post({ op: "flush", id });
    });
  }

  close() {
    this._closed = true;
    this._drop();
  }

  _spawn() {
    let child;
    try {
      child = this._createProcess();
    } catch (error) {
      this._giveUp(error.message);
      return;
    }
    this._child = child;
    child.on("message", (message) => {
      if (child === this._child) this._onMessage(message);
    });
    child.once("exit", (code) => {
      if (child === this._child) this._restart(`exit ${code}`);
    });
    child.once("error", (error) => {
      if (child === this._child) this._restart(String(error?.message || "error"));
    });
    this._post({ op: "open", modelPath: this._modelPath });
  }

  _onMessage(message) {
    if (message.event === "speech") {
      const { track, start, end, ranOn } = message;
      this.emit("speech", { track, start, end, ranOn });
    } else if (message.event === "flushed") {
      this._settleFlush(message.id);
    } else if (message.event === "broken") {
      this._restart(message.message);
    }
  }

  _restart(detail) {
    this._drop();
    if (this._closed) return;
    this._restarts += 1;
    this.logger.warn("Call speech detector stopped", { detail, restarts: this._restarts });
    if (this._restarts > MAX_RESTARTS) this._giveUp(detail);
    else this._spawn();
  }

  _giveUp(detail) {
    if (this._closed) return;
    this.close();
    this.emit("broken", { detail });
  }

  /** Lets go of the process and of everything waiting on it. */
  _drop() {
    const child = this._child;
    this._child = null;
    for (const id of [...this._flushes.keys()]) this._settleFlush(id);
    try {
      child?.kill();
    } catch {
      // Already gone.
    }
  }

  _settleFlush(id) {
    const done = this._flushes.get(id);
    this._flushes.delete(id);
    done?.();
  }

  _post(message) {
    try {
      this._child?.postMessage(message);
    } catch (error) {
      this.logger.debug("Call speech detector did not take a message", { error: error.message });
    }
  }
}

module.exports = { CallSpeech };
