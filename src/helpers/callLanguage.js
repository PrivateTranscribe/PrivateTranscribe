"use strict";

/**
 * CallLanguage - which language each phrase of one call is written in: the one
 * the user picked, or, with "auto", the one Whisper hears.
 *
 * Whisper hears the language of a whole sentence well and of a word or two
 * badly, and a phrase written in the wrong language comes out translated. So
 * Whisper listens to every phrase, and where it is in doubt, the language of the
 * last whole sentence counts for more. Measured with Turbo on 90 Danish
 * recordings, when the call was in Danish already: cut to 0.8 s, 21 were heard as
 * English and not 40, cut to 1.5 s, 3 and not 7. Of 17 English sentences in that
 * call, none was heard as Danish at any length.
 */

const {
  LANGUAGE_SNAP_MIN_SHARE,
  normalizeAllowedLanguages,
  resolveLockableLanguage,
} = require("./whisperLanguage");

const AUTO = "auto";
// The sound of a phrase has up to 0.6 s of room around the words.
const WHOLE_SENTENCE_MS = 3500;
const LAST_LANGUAGE_WEIGHT = 8;
// Keeps the weight from counting between two languages that are both ruled out.
const DOUBT = 0.001;

class CallLanguage {
  /**
   * @param {string} language a language code, or "auto"
   * @param {string[]} [spoken] the languages the user speaks, which "auto" picks among
   */
  constructor(language, spoken = []) {
    /** What to ask the engine for: a language, or "auto" to have it listen. */
    this.code = language;
    this.automatic = language === AUTO;
    /** The languages the call can be in. Empty when it can be any. */
    this.candidates = this.automatic ? normalizeAllowedLanguages(spoken) : [language];
    this._last = new Map();
  }

  /**
   * Takes in what the engine heard in an "auto" phrase.
   * @param {"you" | "them"} track the two sides can speak different languages
   * @returns {string | null} the language to write it in again, when the engine
   *   took it for another one
   */
  heard(track, durationMs, result) {
    const detected = resolveLockableLanguage(result);
    if (!detected) return null;
    const share = result.language_probabilities ?? { [detected]: 1 };
    const last = this._last.get(track) ?? [...this._last.values()][0];
    const weigh = (code) =>
      ((share[code] ?? 0) + DOUBT) * (code === last ? LAST_LANGUAGE_WEIGHT : 1);
    const among = this.candidates.length ? this.candidates : Object.keys(share);
    const language = among.reduce((best, code) => (weigh(code) > weigh(best) ? code : best));

    if (durationMs >= WHOLE_SENTENCE_MS) {
      // A language the user does not speak, such as a guest's, stays as it was heard.
      const floor = (share[detected] ?? 0) * LANGUAGE_SNAP_MIN_SHARE;
      if ((share[language] ?? 0) < floor) return null;
      this._last.set(track, language);
    }
    return language === detected ? null : language;
  }
}

module.exports = { CallLanguage, AUTO, WHOLE_SENTENCE_MS };
