"use strict";

/**
 * CallSession - one call, from Start until its last line is written.
 *
 * Two sides are recorded apart and never mixed: "you" from the microphone and
 * "them" from the voice app. Each is cut at its pauses, and each phrase goes
 * through the same local engines as dictation, behind any dictation.
 *
 * The "you" side is silent for what the others cannot have heard: while a
 * dictation records, and after the voice app let go of the microphone.
 *
 * Emits "changed" (read getState() again), "text" (a written line), "levels"
 * { you, them } and, once, "done".
 */

const fs = require("fs");
const path = require("path");
const EventEmitter = require("events");
const debugLogger = require("./debugLogger");
const { CallTrack, peakOf, SAMPLES_PER_MS } = require("./callTrack");
const { CallTextQueue } = require("./callTextQueue");
const { CallLanguage } = require("./callLanguage");

// Room around a phrase, so a soft first or last sound is not cut off.
const PAD_MS = 300;
// After a phrase that ran on, the next one starts a tenth of a second later.
const RAN_ON_PAD_MS = 50;
// The microphone's sound is a moment behind the dictation that just ended.
const DICTATION_TAIL_MS = 400;
const LEVEL_EVERY_MS = 200;
// One side went quiet because its recorder stopped, not because nobody spoke.
const STALL_MS = 5000;
// The microphone page keeps trying after a problem. A whole new one is for when
// that got stuck too.
const MIC_PROBLEM_STALL_MS = 30_000;
const WATCH_EVERY_MS = 2000;
// How often the app's sound may break in a row. One that has run for a while
// since then counts as working again.
const MAX_APP_RESTARTS = 3;
const APP_RETRY_MS = 1000;
const APP_WORKS_AGAIN_MS = 5 * 60_000;
// Nobody is on the microphone in the voice app and it plays nothing at all.
const LEFT_CALL_MS = 60_000;
// The app has been in a call this long without one sound from anybody.
const SILENT_APP_MS = 45_000;
// Long enough for friends who say nothing while they play. After that the others
// have most likely left, and only the user's own room would be written down.
const NOBODY_SPOKE_MS = 30 * 60_000;
// Below this the PC keeps up and there is nothing to say about it.
const BEHIND_MS = 20_000;
// Windows' conversion leaves ±1 in silence.
const SILENCE_PEAK = 1;

class CallSession extends EventEmitter {
  constructor({
    call,
    dir,
    plan,
    target,
    spokenLanguages,
    store,
    engine,
    createAppAudio,
    createMic,
    createSpeech,
    isAppOnMic = () => null,
    now = () => performance.now(),
    logger = debugLogger,
  }) {
    super();
    Object.assign(this, { call, dir, plan, target, store, engine, isAppOnMic, now, logger });
    this.status = "starting";
    this._createAppAudio = createAppAudio;
    this._createMic = createMic;
    this._createSpeech = createSpeech;

    this.micProblem = null;
    this._tracks = {};
    this._lastPieceEnd = { you: 0, them: 0 };
    this._lastSoundAt = {};
    this._levels = { you: 0, them: 0 };
    this._levelsAt = 0;
    this._appRestarts = 0;
    this._appRestartedAt = -Infinity;
    this._restartingApp = false;
    this._heardApp = false;
    this._wholeOutput = false;
    this._appWasOnMic = false;
    this._aloneSince = null;
    this._dictating = false;
    this._dictationEndedAt = -Infinity;
    this._watch = null;

    this.queue = new CallTextQueue({
      store,
      engine,
      plan,
      language: new CallLanguage(call.language, spokenLanguages),
      fileOf: (track) => this.fileOf(track),
      beforeRead: (track) => this._tracks[track]?.flush(),
      logger,
    });
    this.queue.waitForEnd(!plan.live);
    this.queue.on("text", (line) => {
      this.emit("text", line);
      this._checkSpeed();
    });
    this.queue.on("changed", () => this.emit("changed"));
    this.queue.on("idle", () => this._finishIfDone());
  }

  fileOf(track) {
    return path.join(this.dir, `${track}.pcm`);
  }

  /**
   * Resolves once the app's sound is coming in.
   * @returns {Promise<{ ok: true } | { ok: false, step: string, code: string }>}
   */
  async start() {
    try {
      return await this._start();
    } catch (error) {
      this._release();
      return { ok: false, step: "start", code: error.code || error.message };
    }
  }

  async _start() {
    fs.mkdirSync(this.dir, { recursive: true });
    this._startedAt = this.now();
    this._tracks.you = new CallTrack(this.fileOf("you"), this._startedAt);
    this._tracks.them = new CallTrack(this.fileOf("them"), this._startedAt);

    this._speech = this._createSpeech();
    this._speech.on("speech", (phrase) => this._onPhrase(phrase));
    this._speech.on("broken", () => void this.stop("detector-failed"));
    this._speech.start();

    void this.engine.warm(this.plan);
    const opened = await this._openAppAudio();
    if (!opened.ok) {
      this._release();
      return opened;
    }
    if (this.status !== "starting") return { ok: true };
    this._openMic();
    this.status = "recording";
    this._heardAt = this.now();
    this._watch = setInterval(() => this._check(), WATCH_EVERY_MS);
    this._watch.unref?.();
    this.emit("changed");
    return { ok: true };
  }

  _openAppAudio() {
    return new Promise((resolve) => {
      const audio = this._createAppAudio();
      this._appAudio = audio;
      let running = false;
      audio.on("started", () => {
        running = true;
        this._tracks.them.resync();
        this._lastSoundAt.them = this.now();
        resolve({ ok: true });
      });
      audio.on("whole-output", () => {
        this._wholeOutput = true;
        this.emit("changed");
      });
      audio.on("data", (pcm) => {
        if (audio === this._appAudio) this._onSound("them", pcm);
      });
      audio.on("ended", ({ reason }) => {
        resolve({ ok: true });
        if (reason === "app-closed") void this.stop("app-closed");
      });
      audio.on("failed", (detail) => {
        if (!running) resolve({ ok: false, ...detail });
        else if (audio === this._appAudio) void this._restartAppAudio();
      });
      audio.start(this.target);
    });
  }

  async _restartAppAudio() {
    if (this._restartingApp) return;
    this._restartingApp = true;
    try {
      if (this.now() - this._appRestartedAt > APP_WORKS_AGAIN_MS) this._appRestarts = 0;
      while (this.status === "recording" && this._appRestarts < MAX_APP_RESTARTS) {
        this._appRestarts += 1;
        this._appRestartedAt = this.now();
        this.logger.warn("The call lost the app's sound, starting it again", {
          attempt: this._appRestarts,
        });
        const { ok, code } = await this._openAppAudio();
        if (ok) return;
        if (code === "not-running") return void this.stop("app-closed");
        await new Promise((resolve) => setTimeout(resolve, APP_RETRY_MS));
      }
      void this.stop("sound-lost");
    } finally {
      this._restartingApp = false;
    }
  }

  _openMic() {
    const mic = this._createMic();
    this._mic = mic;
    this._lastSoundAt.you = this.now();
    mic.on("data", (pcm) => {
      if (this.micProblem) this._setMicProblem(null);
      this._onSound("you", pcm);
    });
    mic.on("problem", ({ code }) => this._setMicProblem(code));
    mic.start();
  }

  _setMicProblem(code) {
    if (this.micProblem === code) return;
    this.micProblem = code;
    this._tracks.you?.resync();
    this.emit("changed");
  }

  _onSound(track, pcm) {
    if (this.status !== "recording" && this.status !== "starting") return;
    const now = this.now();
    this._lastSoundAt[track] = now;
    let sound = pcm;
    if (track === "you" && (this._isDictated(now) || this._appLeftMic())) {
      sound = Buffer.alloc(pcm.length);
    }
    const peak = peakOf(sound);
    if (track === "them" && peak > SILENCE_PEAK) {
      // On the whole output it can be another app that plays on after the call.
      if (!this._wholeOutput) this._aloneSince = null;
      this._heardAt = now;
      if (!this._heardApp) {
        this._heardApp = true;
        this.emit("changed");
      }
    }
    this._reportLevel(track, peak, now);

    let at;
    let filled;
    try {
      ({ at, filled } = this._tracks[track].write(sound, now));
    } catch (error) {
      this.logger.error("The call's sound could not be saved", { error: error.message });
      void this.stop(error.code === "ENOSPC" ? "disk-full" : "sound-lost");
      return;
    }
    if (filled > 0) this._speech.cut(track);
    this._speech.feed(track, at, sound);
  }

  _isDictated(now) {
    return this._dictating || now - this._dictationEndedAt < DICTATION_TAIL_MS;
  }

  /** The voice app had the microphone and has let go of it, so nobody hears the user there. */
  _appLeftMic() {
    return this._appWasOnMic && this.isAppOnMic() === false;
  }

  _reportLevel(track, peak, now) {
    this._levels[track] = Math.max(this._levels[track], peak / 32768);
    if (now - this._levelsAt < LEVEL_EVERY_MS) return;
    this._levelsAt = now;
    this.emit("levels", this._levels);
    this._levels = { you: 0, them: 0 };
  }

  _onPhrase({ track, start, end, ranOn }) {
    const toMs = (samples) => Math.round(samples / SAMPLES_PER_MS);
    const trackEnd = toMs(this._tracks[track].samples);
    const startMs = Math.max(this._lastPieceEnd[track], toMs(start) - PAD_MS);
    const endMs = Math.min(trackEnd, toMs(end) + (ranOn ? RAN_ON_PAD_MS : PAD_MS));
    if (endMs <= startMs) return;
    this._lastPieceEnd[track] = endMs;
    try {
      this.queue.add(this.store.addSegment(this.call.id, { track, startMs, endMs }));
    } catch (error) {
      this.logger.error("A phrase of the call could not be saved", { error: error.message });
    }
  }

  /** What the dictation is doing now. Both false when there is none. */
  setDictation({ recording, processing }) {
    if (this._dictating && !recording) this._dictationEndedAt = this.now();
    if (this._dictating !== recording) {
      this._dictating = recording;
      this.emit("changed");
    }
    this.queue.hold(recording || processing);
  }

  // Runs every two seconds while the call records.
  _check() {
    const now = this.now();
    if (now - this._lastSoundAt.you > (this.micProblem ? MIC_PROBLEM_STALL_MS : STALL_MS)) {
      this._lastSoundAt.you = now;
      this._tracks.you.resync();
      this._mic.restart();
    }
    if (now - this._lastSoundAt.them > STALL_MS && !this._restartingApp) {
      this._lastSoundAt.them = now;
      const stalled = this._appAudio;
      this._appAudio = null;
      stalled?.stop();
      void this._restartAppAudio();
    }

    // Null means "cannot tell", and a call is never ended on a guess.
    const onMic = this.isAppOnMic();
    if (onMic) {
      this._appWasOnMic = true;
      this._aloneSince = null;
    } else if (this._appLeftMic()) {
      this._aloneSince ??= now;
      if (now - this._aloneSince > LEFT_CALL_MS) void this.stop("left-call");
    }
    if (now - this._heardAt > NOBODY_SPOKE_MS) void this.stop("nobody-spoke");
    this.emit("changed");
  }

  // A graphics card that gave up leaves Whisper on the processor, where it would
  // take the PC from the game and still fall behind.
  _checkSpeed() {
    if (this.status !== "recording" || !this.plan.live || this.engine.keepsUp(this.plan)) return;
    this.plan = { ...this.plan, live: false };
    this.queue.waitForEnd(true);
    this.emit("changed");
  }

  /** Ends the recording. The text may take longer: wait for "done". */
  async stop(reason = "stopped") {
    if (this.status !== "recording" && this.status !== "starting") return;
    const durationMs = Math.round(this.now() - this._startedAt);
    this.status = "finishing";
    this._stopRecorders();
    this._save({ status: "finishing", durationMs, endReason: reason });
    this.call = { ...this.call, status: "finishing", durationMs, endReason: reason };
    this.emit("changed");

    await this._speech.flush();
    this._speech.close();
    this._closeTracks();
    this._flushed = true;
    this.queue.waitForEnd(false);
    this._finishIfDone();
  }

  _finishIfDone() {
    if (this.status !== "finishing" || !this._flushed || this.queue.waiting) return;
    this._end(this.queue.failed ? "interrupted" : "done");
  }

  /** The app is closing: keep what there is, without waiting for anything. */
  shutdown() {
    if (this.status === "ended") return;
    const recording = this.status === "recording" || this.status === "starting";
    if (recording) {
      this._stopRecorders();
      this._save({
        durationMs: Math.round(this.now() - this._startedAt),
        endReason: "app-quit",
      });
    }
    this._speech?.close();
    this._closeTracks();
    this._end(this.queue.waiting || this.queue.failed ? "interrupted" : "done");
  }

  _end(status) {
    this.status = "ended";
    this.queue.close();
    this._save({ status });
    this.emit("done", { status });
  }

  // On a full disk the database fails too, and the call must still come to an end.
  _save(changes) {
    try {
      this.store.update(this.call.id, changes);
    } catch (error) {
      this.logger.error("The call could not be saved", { error: error.message });
    }
  }

  _stopRecorders() {
    clearInterval(this._watch);
    this._appAudio?.stop();
    this._mic?.stop();
  }

  /** Nothing was recorded: let go of everything without saving. */
  _release() {
    this.status = "ended";
    this.queue.close();
    this._stopRecorders();
    this._speech?.close();
    this._closeTracks();
  }

  _closeTracks() {
    for (const track of Object.values(this._tracks)) {
      try {
        track.close();
      } catch (error) {
        this.logger.warn("A call sound file did not close cleanly", { error: error.message });
      }
    }
  }

  getState() {
    const elapsed = this._startedAt === undefined ? 0 : this.now() - this._startedAt;
    const oldest = this.queue.oldestStartMs;
    const behindMs = oldest === null ? 0 : Math.round(elapsed - oldest);
    return {
      status: this.status,
      call: this.call,
      live: this.plan.live,
      waiting: this.queue.waiting,
      behindMs: this.plan.live && behindMs > BEHIND_MS ? behindMs : 0,
      dictating: this._dictating,
      micProblem: this.micProblem,
      appSilent: !this._heardApp && elapsed > SILENT_APP_MS,
      wholeOutput: this._wholeOutput,
    };
  }
}

module.exports = { CallSession };
