"use strict";

/**
 * CallTextQueue - turns the phrases of one call into text, one at a time and in
 * the order they were said. The same queue writes a call that is running and
 * finishes one that was cut short.
 *
 * Dictation goes first: while it is held, nothing new is sent to the engine. The
 * phrase being written is not stopped, because whisper-server works on to the
 * end of it anyway (measured), and it is mostly done before the user is.
 *
 * Emits "text" (the saved line), "changed" when the number of waiting phrases
 * moves, and "idle" when the last one is done.
 */

const EventEmitter = require("events");
const debugLogger = require("./debugLogger");
const { readTrackPcm, SAMPLES_PER_MS } = require("./callTrack");
const { WHISPER_BUSY_WITH_FILE } = require("./whisperServer");

const MAX_ATTEMPTS = 3;
const RETRY_MS = 2000;
// Dictation on another model has to load its own back each time the call takes
// the server, so the call leaves it alone until the user has stopped dictating.
const OTHER_MODEL_REST_MS = 15_000;

class CallTextQueue extends EventEmitter {
  /**
   * @param {object} options
   * @param {import("./callLanguage").CallLanguage} options.language
   * @param {(track: string) => string} options.fileOf the sound file of a side
   * @param {(track: string) => void} [options.beforeRead] puts that sound on disk
   */
  constructor({
    store,
    engine,
    plan,
    language,
    fileOf,
    beforeRead = () => {},
    logger = debugLogger,
    retryMs = RETRY_MS,
    restMs = OTHER_MODEL_REST_MS,
  }) {
    super();
    Object.assign(this, { store, engine, plan, language, fileOf, beforeRead, logger });
    Object.assign(this, { retryMs, restMs });
    this._lines = [];
    this._busy = false;
    this._held = false;
    this._waitsForEnd = false;
    this._closed = false;
    this._retry = null;
    this._rest = null;
    /** Lines given up on. Their sound is kept and they can be tried again. */
    this.failed = 0;
  }

  get waiting() {
    return this._lines.length;
  }

  /** When the oldest phrase without text was said, or null. */
  get oldestStartMs() {
    return this._lines[0]?.startMs ?? null;
  }

  add(line) {
    this._lines.push({ ...line, attempts: 0 });
    this.emit("changed");
    void this._run();
  }

  /** True while a dictation needs the engine. */
  hold(held) {
    if (held) {
      clearTimeout(this._rest);
      this._rest = null;
      this._held = true;
      return;
    }
    if (!this._held || this._rest) return;
    const release = () => {
      this._rest = null;
      this._held = false;
      void this._run();
    };
    if (this.engine.hasOtherModel(this.plan)) this._rest = setTimeout(release, this.restMs);
    else release();
  }

  /** True while this PC is too slow to write during the call. */
  waitForEnd(waits) {
    this._waitsForEnd = waits;
    if (!waits) void this._run();
  }

  close() {
    this._closed = true;
    clearTimeout(this._retry);
    clearTimeout(this._rest);
  }

  async _run() {
    if (this._busy || this._retry || !this._lines.length) return;
    this._busy = true;
    try {
      while (this._lines.length && !this._closed && !this._held && !this._waitsForEnd) {
        const line = this._lines[0];
        let text;
        try {
          text = await this._transcribe(line);
          if (this._closed) return;
          this._save(line, text);
        } catch (error) {
          if (this._closed) return;
          // Dictation stops the server to load its own model. Not this phrase's fault.
          if (this._held) continue;
          if (this._triesAgain(line, error)) return;
          this.failed += 1;
          text = null;
        }
        this._lines.shift();
        if (text) {
          const { id, callId, track, startMs, endMs, speaker } = line;
          this.emit("text", { id, callId, track, startMs, endMs, speaker, text });
        }
        this.emit("changed");
      }
    } finally {
      this._busy = false;
    }
    if (!this._lines.length && !this._closed) this.emit("idle");
  }

  /** False when the line has had its chances. */
  _triesAgain(line, error) {
    // A file on another model can take an hour, and the call waits for it.
    if (error.code !== WHISPER_BUSY_WITH_FILE) {
      this.logger.warn("A phrase of the call could not be written", {
        id: line.id,
        error: error.message,
      });
      line.attempts += 1;
      if (line.attempts >= MAX_ATTEMPTS) return false;
    }
    // The engine is restarting, most likely. Nothing is sent to it until then.
    this._retry = setTimeout(() => {
      this._retry = null;
      void this._run();
    }, this.retryMs);
    return true;
  }

  async _transcribe({ track, startMs, endMs }) {
    this.beforeRead(track);
    const pcm = await readTrackPcm(
      this.fileOf(track),
      startMs * SAMPLES_PER_MS,
      endMs * SAMPLES_PER_MS
    );
    return this.engine.transcribe(pcm, { ...this.plan, language: this.language, track });
  }

  _save({ id }, text) {
    if (text) this.store.setText(id, text);
    // A cough or a key press: there were no words in it.
    else this.store.removeSegment(id);
  }
}

module.exports = { CallTextQueue };
