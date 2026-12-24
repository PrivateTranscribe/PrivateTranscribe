"use strict";

/**
 * CallManager - call transcripts: the one call being recorded, the saved ones,
 * naming the speakers, and deleting the sound.
 *
 * The sound of a call is needed for two things: text that is not written yet,
 * and telling the others apart. The user's own side is deleted as soon as its
 * text is written, the others' side 24 hours after the call.
 *
 * Emits "state" (getState() changed), "line" for each line as it is written,
 * "levels", and "calls" when a saved call changed.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const EventEmitter = require("events");
const debugLogger = require("./debugLogger");
const { CallStore } = require("./callStore");
const { CallEngine } = require("./callEngine");
const { CallSession } = require("./callSession");
const { CallTextQueue } = require("./callTextQueue");
const { CallSpeech } = require("./callSpeech");
const { CallLanguage } = require("./callLanguage");
const { AppAudioCapture, resolveAppAudioExecutable } = require("./appAudioCapture");
const { listCallApps } = require("./callApps");
const { matchVoiceApp, normalizeProcessName } = require("./voiceApps");
const { writeSpeechOnlyWav, matchSpeakers, splitText } = require("./callSpeakers");
const { readTrackPcm, SAMPLES_PER_MS } = require("./callTrack");

const SOUND_KEPT_MS = 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 15 * 60 * 1000;
// Capturing one app's sound came with Windows 10 version 2004.
const FIRST_WINDOWS_BUILD = 19041;
const MAX_SPEAKERS = 10;
const MAX_NAME_LENGTH = 60;
// A dictation whose window died never says it is over.
const MAX_DICTATION_WORK_MS = 2 * 60 * 1000;
const WATCHER_OWNER = "calls";

const IDLE_STATE = {
  status: "idle",
  call: null,
  live: true,
  waiting: 0,
  behindMs: 0,
  dictating: false,
  micProblem: null,
  appSilent: false,
  wholeOutput: false,
};

class CallManager extends EventEmitter {
  constructor({
    databaseManager,
    whisperManager,
    parakeetManager,
    micWatcher,
    createMic,
    callsDir,
    notify = () => {},
    openCallsPage = () => {},
    engine = new CallEngine({ whisperManager, parakeetManager }),
    store = new CallStore(databaseManager),
    createAppAudio = () => new AppAudioCapture(),
    createSpeech = () => new CallSpeech(),
    listApps = listCallApps,
    isSupported = isCallCaptureSupported,
    now = () => Date.now(),
    logger = debugLogger,
  }) {
    super();
    this.store = store;
    this.engine = engine;
    this.diarization = whisperManager.diarizationManager;
    this.micWatcher = micWatcher;
    this.callsDir = callsDir;
    this.logger = logger;
    this.supported = isSupported();
    this._createMic = createMic;
    this._createAppAudio = createAppAudio;
    this._createSpeech = createSpeech;
    this._listApps = listApps;
    this._notify = notify;
    this._openCallsPage = openCallsPage;
    this._now = now;

    this._session = null;
    this._finishing = null; // a saved call whose missing text is being written
    this._naming = null;
    this._dictation = { recording: false, processing: false };
    this._dictationTimer = null;
    this._offers = false;
    // The voice apps in a call the user has been asked about.
    this._offered = new Set();
    // The voice app whose offer was clicked, until the page that starts calls has seen it.
    this._startRequest = null;
    this._sweepTimer = null;
    this._onMicChange = () => this._considerOffer();
  }

  // ---------------------------------------------------------------- lifecycle

  /** Tidies up after the last run. Call once the database is open. */
  init() {
    this._sweepTimer = setInterval(() => this.sweep(), SWEEP_EVERY_MS);
    this._sweepTimer.unref?.();
    try {
      this._closeCutShortCalls();
      this.sweep();
    } catch (error) {
      // A history database that did not open must not keep the app from starting.
      this.logger.error("Saved calls could not be checked", { error: error.message });
    }
  }

  _closeCutShortCalls() {
    for (const { id } of this.store.open()) {
      const status = this.store.unfinished(id).length ? "interrupted" : "done";
      this.store.update(id, {
        status,
        endReason: "app-quit",
        durationMs: this.store.lastEndMs(id),
        soundUntil: this._now() + SOUND_KEPT_MS,
      });
      this._afterText(id, status);
    }
  }

  /** Runs while the app quits, so it waits for nothing. */
  shutdown() {
    clearInterval(this._sweepTimer);
    clearTimeout(this._dictationTimer);
    this.micWatcher.off("change", this._onMicChange);
    this.cancelNaming();
    this._session?.shutdown();
    this._finishing?.queue.close();
  }

  // ------------------------------------------------------------- the live call

  getState() {
    const state = this._session?.getState() || this._finishingState() || IDLE_STATE;
    return {
      ...state,
      supported: this.supported,
      naming: this._naming && { callId: this._naming.callId, startedAt: this._naming.startedAt },
      startRequested: this._startRequest !== null,
    };
  }

  /**
   * The language and model are chosen on the Calls page, so a click on the offer
   * only asks that page to start.
   * @returns {Promise<number | null>} the app to start with, once per click
   */
  async takeStartRequest() {
    const requested = this._startRequest;
    this._startRequest = null;
    if (!requested) return null;
    return (await this.listApps()).find(({ id }) => id === requested)?.pid ?? null;
  }

  /** The apps a call can be written down from, the most likely first. See callApps.js. */
  listApps() {
    return this.supported ? this._listApps() : Promise.resolve([]);
  }

  /** @returns see CallEngine.plan */
  plan(options) {
    return this.engine.plan(options);
  }

  /**
   * @param {object} options
   * @param {number} options.app the pid of one of listApps()
   * @param {string} options.language a language code, or "auto"
   * @param {string[]} options.spokenLanguages what "auto" picks among
   * @returns {Promise<{ ok: true, callId: number } | { ok: false, code: string }>}
   */
  async start({ app: pid, language, spokenLanguages, dictationModel } = {}) {
    if (!this.supported) return { ok: false, code: "unsupported" };
    const app = (await this.listApps()).find((running) => running.pid === pid);
    if (this._session && this._session.status !== "finishing") return { ok: false, code: "busy" };
    const plan = this.engine.plan({ language, spokenLanguages, dictationModel });
    if (!plan.ready) return { ok: false, code: "model-missing" };
    if (!app) return { ok: false, code: "app-not-running" };
    // The live call goes first. The one before it keeps its sound, and the rest
    // of its text can be written when this one is over.
    this._session?.shutdown();
    this._stopFinishing();

    const { engine, model } = plan;
    const call = this.store.create({
      app: app.label,
      language,
      engine,
      model,
      startedAt: this._now(),
    });
    const session = new CallSession({
      call,
      plan,
      dir: this._dirOf(call.id),
      target: { pid: app.pid },
      spokenLanguages,
      store: this.store,
      engine: this.engine,
      createAppAudio: this._createAppAudio,
      createMic: this._createMic,
      createSpeech: this._createSpeech,
      isAppOnMic: () => this._isOnMic(app),
      logger: this.logger,
    });
    this._session = session;
    session.on("changed", () => this.emit("state"));
    session.on("text", (line) => this.emit("line", line));
    session.on("levels", (levels) => this.emit("levels", levels));
    session.on("done", ({ status }) => this._onCallDone(session, status));
    session.setDictation(this._dictation);
    this.micWatcher.setEnabled(true, "call");
    this.emit("state");

    const started = await session.start();
    if (!started.ok) {
      this.logger.warn("The call could not be recorded", started);
      this._session = null;
      this.micWatcher.setEnabled(false, "call");
      this._removeCall(call.id);
      this.emit("state");
      return {
        ok: false,
        code: started.code === "not-running" ? "app-not-running" : "capture-failed",
      };
    }
    return { ok: true, callId: call.id };
  }

  async stop(reason = "stopped") {
    await this._session?.stop(reason);
  }

  /** True from Start until the sound stops; the text can take longer. */
  isRecording() {
    return this._session?.status === "recording" || this._session?.status === "starting";
  }

  _onCallDone(session, status) {
    const { id } = session.call;
    try {
      // From the end of the call: its text can be hours behind on a slow PC.
      const { startedAt, durationMs } = this.store.get(id);
      this.store.update(id, { soundUntil: startedAt + durationMs + SOUND_KEPT_MS });
      this._afterText(id, status);
    } catch (error) {
      // The next launch finds a call that was not closed, and closes it.
      this.logger.error("The call could not be closed", { error: error.message });
    }
    if (this._session === session) this._session = null;
    this.micWatcher.setEnabled(false, "call");
    this.emit("state");
    this.emit("calls");
  }

  // The text is all there, so the sound of the user's own voice has no use left.
  _afterText(id, status) {
    if (status !== "done") return;
    if (!this.store.segments(id).length) {
      // Nobody said a word. An empty call in the list would only be in the way.
      this._removeCall(id);
      return;
    }
    removeQuietly(path.join(this._dirOf(id), "you.pcm"), this.logger);
  }

  /** Called by every window that records dictations. */
  setDictation({ recording = false, processing = false } = {}) {
    this._dictation = { recording: recording === true, processing: processing === true };
    this._session?.setDictation(this._dictation);
    this._finishing?.queue.hold(recording || processing);
    clearTimeout(this._dictationTimer);
    if (this._dictation.processing && !this._dictation.recording) {
      this._dictationTimer = setTimeout(() => this.setDictation(), MAX_DICTATION_WORK_MS);
      this._dictationTimer.unref?.();
    }
  }

  /** True, false, or null when the microphone watcher cannot tell. */
  _isOnMic({ id, processes }) {
    if (!this.micWatcher.process || this.micWatcher.readings === 0) return null;
    // `processes` is from the moment Start was pressed. Teams opens the process
    // that holds the microphone when the call begins, so its id is asked too.
    return this.micWatcher.sessions.some(
      ({ active, name }) =>
        active &&
        (processes.includes(normalizeProcessName(name)) ||
          (id !== null && matchVoiceApp(name)?.id === id))
    );
  }

  // ------------------------------------------------------------------- offers

  /** Whether to ask, when the voice app goes into a call, if it should be written down. */
  setOffers(enabled) {
    const wanted = enabled === true && this.supported;
    if (wanted === this._offers) return;
    this._offers = wanted;
    this.micWatcher.off("change", this._onMicChange);
    if (wanted) this.micWatcher.on("change", this._onMicChange);
    this.micWatcher.setEnabled(wanted, WATCHER_OWNER);
  }

  /**
   * At launch the settings can only be read from a loaded page.
   * @param {{ executeJavaScript(code: string): Promise<unknown> } | null | undefined} page
   */
  async readOffersFrom(page) {
    if (!this.supported || !page) return;
    const wanted = await page.executeJavaScript(
      `localStorage.getItem("experimentalFeatures") === "true" && localStorage.getItem("offerCallTranscript") !== "false"`
    );
    this.setOffers(wanted === true);
  }

  // Only for the apps that are made for calls. A browser uses the microphone for
  // much else, and an offer each time would teach the user to ignore them.
  _considerOffer() {
    const inCall = this.micWatcher.activeApps;
    for (const id of this._offered) {
      if (!inCall.some((app) => app.id === id)) this._offered.delete(id);
    }
    if (this._session) return;
    const app = inCall.find(({ id }) => !this._offered.has(id));
    if (!app) return;
    this._offered.add(app.id);
    this._notify({
      title: `You're in a ${app.label} call`,
      body: "Click to write it down. Tell the others first.",
      onClick: () => {
        // The call can be over by the time the notification is clicked.
        const stillOn = this.micWatcher.activeApps.some(({ id }) => id === app.id);
        this._startRequest = stillOn && !this._session ? app.id : null;
        this._openCallsPage();
        this.emit("state");
      },
    });
  }

  // -------------------------------------------------------------- saved calls

  list(query) {
    return this.store.list(typeof query === "string" ? query : "");
  }

  get(id) {
    const call = this.store.get(id);
    if (!call) return null;
    return { call, lines: this.store.segments(id), unfinished: this.store.unfinished(id).length };
  }

  /** Everything about a call except the one being recorded, also one still being written. */
  delete(id) {
    if (!this._isSaved(id)) return false;
    if (this._session?.call.id === id) {
      if (this.isRecording()) return false;
      this._session.shutdown();
    }
    if (this._finishing?.callId === id) this._stopFinishing();
    if (this._naming?.callId === id) this.cancelNaming();
    const removed = this._removeCall(id);
    this.emit("calls");
    return removed;
  }

  _isSaved(id) {
    return Number.isSafeInteger(id) && Boolean(this.store.get(id));
  }

  _removeCall(id) {
    this._removeSound(id);
    return this.store.delete(id);
  }

  renameSpeaker(id, speaker, name) {
    const call = this.store.get(id);
    if (!call || !Number.isInteger(speaker)) return null;
    const speakerNames = { ...call.speakerNames };
    const clean = String(name || "")
      .trim()
      .slice(0, MAX_NAME_LENGTH);
    if (clean) speakerNames[speaker] = clean;
    else delete speakerNames[speaker];
    this.store.update(id, { speakerNames });
    this.emit("calls");
    return this.store.get(id);
  }

  // ---------------------------------------- text that was missing after a crash

  /** Writes the lines a call is still missing. Progress is in getState(). */
  finishText(id, { spokenLanguages } = {}) {
    const call = this.store.get(id);
    if (!call || this._session || this._finishing) return { ok: false, code: "busy" };
    const lines = this.store.unfinished(id);
    const plan = this._planAgain(call, spokenLanguages);
    if (!plan.ready) return { ok: false, code: "model-missing" };

    const queue = new CallTextQueue({
      store: this.store,
      engine: this.engine,
      plan,
      language: new CallLanguage(call.language, spokenLanguages),
      fileOf: (track) => path.join(this._dirOf(id), `${track}.pcm`),
      logger: this.logger,
    });
    this._finishing = { callId: id, queue };
    queue.on("text", (line) => this.emit("line", line));
    queue.on("changed", () => this.emit("state"));
    queue.on("idle", () => {
      const status = queue.failed ? "interrupted" : "done";
      this._stopFinishing();
      this.store.update(id, { status });
      this._afterText(id, status);
      this.emit("calls");
    });
    queue.hold(this._isDictating());
    for (const line of lines) queue.add(line);
    if (!lines.length) queue.emit("idle");
    return { ok: true };
  }

  _planAgain({ language, model }, spokenLanguages) {
    return this.engine.plan({ language, spokenLanguages, dictationModel: model });
  }

  _stopFinishing() {
    this._finishing?.queue.close();
    this._finishing = null;
    this.emit("state");
  }

  _finishingState() {
    if (!this._finishing) return null;
    const { callId, queue } = this._finishing;
    const call = this.store.get(callId);
    return { ...IDLE_STATE, status: "finishing", call, waiting: queue.waiting };
  }

  // ----------------------------------------------------------- who said what

  /**
   * Tells the others in a saved call apart. Slow: about a quarter of the time
   * they spoke, on the processor.
   * @param {object} options
   * @param {number} [options.count] how many others there were, when known
   * @param {string[]} [options.spokenLanguages] for a call whose language was "auto"
   */
  async nameSpeakers(id, { count, spokenLanguages } = {}) {
    if (this._naming) return { ok: false, code: "busy" };
    if (!this._isSaved(id)) return { ok: false, code: "sound-deleted" };
    const call = this.store.get(id);
    const trackFile = path.join(this._dirOf(id), "them.pcm");
    if (!fs.existsSync(trackFile)) return { ok: false, code: "sound-deleted" };
    const lines = this.store.segments(id).filter(({ track }) => track === "them");
    if (!lines.length) return { ok: false, code: "no-speech" };
    const expected =
      Number.isInteger(count) && count >= 1 && count <= MAX_SPEAKERS ? count : undefined;
    if (expected === 1) {
      this.store.setSpeakers(
        id,
        lines.map((line) => ({ id: line.id, speaker: 0 })),
        { speakerCount: 1, speakerNames: call.speakerNames }
      );
      this.emit("calls");
      return { ok: true, speakerCount: 1 };
    }
    if (!this.diarization.getModelStatus().ready) return { ok: false, code: "model-missing" };

    const controller = new AbortController();
    this._naming = { callId: id, controller, startedAt: this._now() };
    this.emit("state");
    const wavFile = path.join(this._dirOf(id), "speech.wav");
    try {
      const placed = await writeSpeechOnlyWav(trackFile, lines, wavFile);
      const { segments } = await this.diarization.diarizeWavFileInWorker(wavFile, {
        signal: controller.signal,
        ...(expected ? { expectedSpeakers: expected } : {}),
      });
      const matched = matchSpeakers(placed, segments);
      const result = await this._writeParts(
        { call, spokenLanguages, trackFile, signal: controller.signal },
        matched
      );
      if (controller.signal.aborted) return { ok: false, code: "cancelled" };
      const speakers = new Set(
        result.flatMap((line) => (line.parts || [line]).map(({ speaker }) => speaker))
      );
      speakers.delete(null);
      // New numbers, so a name given to the old number would be on the wrong person.
      this.store.setSpeakers(id, result, { speakerCount: speakers.size, speakerNames: {} });
      return { ok: true, speakerCount: speakers.size };
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, code: "cancelled" };
      this.logger.error("Naming the speakers of a call failed", { error: error.message });
      return { ok: false, code: "failed" };
    } finally {
      removeQuietly(wavFile, this.logger);
      this._naming = null;
      this.emit("state");
      this.emit("calls");
    }
  }

  // A phrase with two people in it is heard again in parts, to tell whose words
  // are whose. When that is not clear the phrase stays whole.
  async _writeParts({ call, spokenLanguages, trackFile, signal }, matched) {
    const language = new CallLanguage(call.language, spokenLanguages);
    const options = { ...this._planAgain(call, spokenLanguages), language, track: "them" };
    const result = [];
    for (const { line, speaker, parts } of matched) {
      let written = null;
      if (parts.length && options.ready) {
        // A part can be too short to hear its language in, the whole line is not.
        if (language.automatic) await this._hearAgain(trackFile, line, options, signal);
        const heard = [];
        for (const part of parts) {
          heard.push(await this._hearAgain(trackFile, part, options, signal));
          if (signal.aborted) return result;
        }
        const texts = splitText(line.text, heard);
        written = texts && parts.map((part, i) => ({ ...part, track: "them", text: texts[i] }));
      }
      result.push({ id: line.id, speaker, ...(written ? { parts: written } : {}) });
    }
    return result;
  }

  async _hearAgain(trackFile, { startMs, endMs }, options, signal) {
    for (;;) {
      await this._dictationIsOver(signal);
      if (signal.aborted) return "";
      try {
        const pcm = await readTrackPcm(trackFile, startMs * SAMPLES_PER_MS, endMs * SAMPLES_PER_MS);
        return await this.engine.transcribe(pcm, options);
      } catch (error) {
        if (this._isDictating()) continue; // it stopped the server for its own model
        this.logger.warn("Part of a call line could not be heard again", {
          error: error.message,
        });
        return "";
      }
    }
  }

  _isDictating() {
    return this._dictation.recording || this._dictation.processing;
  }

  async _dictationIsOver(signal) {
    while (this._isDictating() && !signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  cancelNaming() {
    this._naming?.controller.abort();
  }

  // ----------------------------------------------------------------- the sound

  /** Deletes the sound of a saved call now instead of after 24 hours. */
  deleteSound(id) {
    if (!this._isSaved(id)) return false;
    if (this._session?.call.id === id || this._naming?.callId === id) return false;
    if (this._finishing?.callId === id) this._stopFinishing();
    this._forgetSound(id);
    this.emit("calls");
    return true;
  }

  /** Deletes sound that is past its time, and sound whose call is gone. */
  sweep() {
    let entries = [];
    try {
      entries = fs.readdirSync(this.callsDir, { withFileTypes: true });
    } catch (error) {
      if (error.code !== "ENOENT") {
        this.logger.warn("The call sound folder could not be read", { error: error.message });
      }
    }
    const inUse = new Set(
      [this._session?.call.id, this._naming?.callId, this._finishing?.callId].filter(Boolean)
    );
    for (const entry of entries) {
      const id = Number(entry.name);
      if (!entry.isDirectory() || inUse.has(id)) continue;
      const call = Number.isInteger(id) ? this.store.get(id) : null;
      if (!call) removeQuietly(path.join(this.callsDir, entry.name), this.logger);
      else if (!call.soundUntil || call.soundUntil <= this._now()) {
        this._forgetSound(id);
        this.emit("calls");
      }
    }
  }

  // Lines without text can never get any once the sound is gone.
  _forgetSound(id) {
    this._removeSound(id);
    this.store.dropUnfinished(id);
    this.store.update(id, { soundUntil: null, status: "done" });
    this._afterText(id, "done");
  }

  _removeSound(id) {
    removeQuietly(this._dirOf(id), this.logger);
  }

  // A page sends the id and the folder is deleted, so it may only be a call's number.
  _dirOf(id) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError("Not a call id");
    return path.join(this.callsDir, String(id));
  }
}

function removeQuietly(target, logger) {
  try {
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (error) {
    // The next sweep tries again.
    logger.warn("Call sound could not be deleted", { error: error.message });
  }
}

function isCallCaptureSupported() {
  if (process.platform !== "win32" || !resolveAppAudioExecutable()) return false;
  return Number(os.release().split(".")[2]) >= FIRST_WINDOWS_BUILD;
}

module.exports = { CallManager, SOUND_KEPT_MS };
