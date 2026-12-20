"use strict";

/**
 * CallEngine - which local engine writes down a call, and one phrase at a time
 * through it.
 *
 * Parakeet is fast on any processor and good at English. At Danish it got twice
 * as many words wrong as Whisper Turbo (31 % against 15 %), so every other
 * language goes to Whisper. A language is never moved to the other engine
 * without saying so: a missing model is reported, not worked around.
 *
 * Dictation uses the same two engines. The caller holds phrases back while a
 * dictation runs, and a phrase that is already queued waits behind it.
 */

const { createPcm16WavBuffer, pcm16ToFloat32 } = require("./wavPcm");
const { removeFillerWords } = require("./fillerWords");
const { isCreditText, stripTrailingCredit } = require("../utils/subtitleCredit");
const { CallLanguage } = require("./callLanguage");

const SAMPLE_RATE = 16000;
const PARAKEET_MODEL = "parakeet-tdt-0.6b-v3";
const ROOM = Buffer.alloc(SAMPLE_RATE); // half a second of silence
const PARAKEET_LANGUAGES = new Set(["en"]);
const DEFAULT_WHISPER_MODEL = "turbo";
// Good enough for a room of people, best first. Base and Tiny are not.
const CALL_WHISPER_MODELS = ["turbo", "large", "medium"];

// Whisper can return nothing for a request shorter than a second.
const MIN_WHISPER_SAMPLES = Math.round(1.25 * SAMPLE_RATE);
// A friend on a bad microphone can be 40 dB down, and Parakeet returns nothing
// for quiet sound. Past this much gain it is noise.
const TARGET_LEVEL = 0.5;
const MAX_GAIN = 60;

class CallEngine {
  constructor({ whisperManager, parakeetManager }) {
    this.whisper = whisperManager;
    this.parakeet = parakeetManager;
  }

  /**
   * What a call in `language` would run on. With "auto" that is Whisper, which
   * can hear the language, unless the user speaks only languages Parakeet is for.
   *
   * `dictationModel` is the Whisper model dictation has chosen, or null when it
   * uses something else. whisper-server holds one model, so a call on the same
   * one leaves it loaded for both.
   *
   * @returns {{ ready: true, engine: string, model: string, live: boolean }
   *   | { ready: false, engine: string, model: string }} `live` is false when
   *   this PC is too slow to keep up, and the text is written after the call
   */
  plan({ language, spokenLanguages = [], dictationModel = null }) {
    const { candidates } = new CallLanguage(language, spokenLanguages);
    const forParakeet =
      candidates.length > 0 && candidates.every((code) => PARAKEET_LANGUAGES.has(code));
    if (forParakeet && this.parakeet.isModelDownloaded(PARAKEET_MODEL)) {
      return { ready: true, engine: "parakeet", model: PARAKEET_MODEL, live: true };
    }
    const wanted = CALL_WHISPER_MODELS.includes(dictationModel)
      ? [dictationModel, ...CALL_WHISPER_MODELS]
      : CALL_WHISPER_MODELS;
    const model = wanted.find((name) => this.whisper.isModelDownloaded(name));
    if (model) {
      return { ready: true, engine: "whisper", model, live: this.whisper.usesGraphicsCard() };
    }
    return forParakeet
      ? { ready: false, engine: "parakeet", model: PARAKEET_MODEL }
      : { ready: false, engine: "whisper", model: DEFAULT_WHISPER_MODEL };
  }

  /** Loads the model ahead of the first phrase. Never throws. */
  async warm({ engine, model }) {
    try {
      if (engine === "parakeet") await this.parakeet.engine.start(model);
      else await this.whisper.loadModelForCall(model);
    } catch {
      // The first phrase loads it again and reports what is wrong.
    }
  }

  /** Whether the engine can still keep up. Whisper can lose the graphics card mid-call. */
  keepsUp({ engine }) {
    return engine === "parakeet" || this.whisper.usesGraphicsCard();
  }

  /** Whether Whisper now holds another model than the call's, so dictation uses that one. */
  hasOtherModel({ engine, model }) {
    return engine === "whisper" && this.whisper.hasOtherModelLoaded(model);
  }

  /**
   * @param {Buffer} pcm one phrase, 16 kHz mono 16-bit
   * @param {object} options the call's plan, and
   * @param {CallLanguage} options.language
   * @param {"you" | "them"} options.track who said it
   * @returns {Promise<string>} the words, or "" when nobody said any
   */
  async transcribe(pcm, { engine, model, language, track }) {
    const loud = raiseLevel(pcm);
    if (!loud) return "";
    if (engine === "parakeet") {
      const hear = (sound) =>
        this.parakeet.engine.transcribeCallPiece(pcm16ToFloat32(sound), { model });
      // Parakeet can hear nothing at all in quiet speech that starts inside a word,
      // as a piece does when somebody talks past the detector's limit. Of 120 such
      // pieces it lost 38. Quiet around the same sound brings the words back.
      const text = (await hear(loud)) || (await hear(Buffer.concat([ROOM, loud, ROOM])));
      return cleanText(removeFillerWords(text, { languages: language.candidates }));
    }
    const wav = createPcm16WavBuffer(padTo(loud, MIN_WHISPER_SAMPLES), SAMPLE_RATE, 1, 16);
    const durationSeconds = pcm.length / 2 / SAMPLE_RATE;
    const write = (code) =>
      this.whisper.transcribeCallPiece(wav, { model, language: code, durationSeconds });
    let result = await write(language.code);
    const right = language.automatic && language.heard(track, durationSeconds * 1000, result);
    if (right) result = await write(right);
    return cleanText(result?.text);
  }
}

/**
 * Turns quiet speech up. The level is read near the top of the sound and not at
 * its one loudest sample, which is often a key press. Null when it is silence.
 */
function raiseLevel(pcm) {
  const count = Math.floor(pcm.length / 2);
  if (!count) return null;
  const bins = new Uint32Array(1025);
  for (let i = 0; i < count; i++) bins[Math.abs(pcm.readInt16LE(i * 2)) >> 5] += 1;
  let above = Math.floor(count * 0.005);
  let bin = 1024;
  while (bin > 0 && above >= bins[bin]) above -= bins[bin--];
  const level = ((bin + 1) * 32) / 32768;
  if (bin === 0 && bins[0] === count) {
    // Everything under 32 of 32768: look closer before calling it silence.
    let peak = 0;
    for (let i = 0; i < count; i++) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i * 2)));
    if (peak <= 8) return null;
  }
  const gain = Math.min(TARGET_LEVEL / level, MAX_GAIN);
  if (gain <= 1) return pcm;
  const out = Buffer.allocUnsafe(count * 2);
  for (let i = 0; i < count; i++) {
    const value = Math.round(pcm.readInt16LE(i * 2) * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
  }
  return out;
}

function padTo(pcm, samples) {
  const missing = samples * 2 - pcm.length;
  return missing > 0 ? Buffer.concat([pcm, Buffer.alloc(missing)]) : pcm;
}

// What Whisper writes for a cough or a key press: "[Music]", "(laughs)", "...",
// or a subtitle credit.
function cleanText(raw) {
  const text = String(raw || "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text || /^[([*♪][^)\]]*[)\]*♪]$/u.test(text) || !/[\p{L}\p{N}]/u.test(text)) return "";
  if (isCreditText(text)) return "";
  return stripTrailingCredit(text).trim();
}

module.exports = { CallEngine, raiseLevel, cleanText, PARAKEET_MODEL, DEFAULT_WHISPER_MODEL };
