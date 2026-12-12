/**
 * Recognise a subtitle credit that Whisper wrote after real speech.
 *
 * Whisper learned from subtitled video, where a track often ends with a
 * credit line. Over the silence at the end of a dictation it can write one of
 * those lines after the words the user said: "Det er fint. Danske tekster af
 * Nicolai Winther." This module handles a credit that trails real speech;
 * `nonSpeechArtifact.ts` drops a transcript that is nothing but known credit
 * lines, from the same list in `src/config/subtitleCredits.json`.
 *
 * A person can say a sentence shaped like a credit ("Text av Björn Ulvaeus",
 * "Transcribed by Sarah Jensen"), so the shape alone never removes text.
 * There are two levels of evidence:
 * - `isKnownCreditLine`: a credit naming who Whisper's training subtitles
 *   name (Nicolai Winther, the Amara.org community, ZDF for funk). Nobody
 *   dictates those, so `stripTrailingCredit` removes one from the end of a
 *   dictation on the text alone.
 * - `isCreditSentence`: any credit opening plus a short attribution of names,
 *   numbers and linking words. `dictationTail.js` removes such a sentence
 *   only when Whisper also placed it after the speech detector heard the
 *   speech end.
 *
 * Only the end of a transcript is touched, and only after a sentence end
 * (`.`, `!`, `?`, `…`) or a segment break. The check does not depend on the
 * detected language: a Danish credit after English speech goes as well.
 *
 * Sources for the credit forms: real Danish dictations ("Danske
 * tekster af Nicolai Winther"), https://github.com/openai/whisper/discussions/928
 * and the Bag of Hallucinations lists, MIT licence:
 * https://github.com/DSP-AGH/ICASSP2025_Whisper_Hallucination
 */

// The credit patterns live in JSON because the renderer's
// nonSpeechArtifact.ts reads the same list, and it cannot load this file.
const creditData = require("../config/subtitleCredits.json");

const compile = (sources) => sources.map((source) => new RegExp(source, "u"));

/**
 * Openings of a credit line in Danish, Norwegian, Swedish, German, French,
 * Dutch, Spanish, Italian, Portuguese, Polish and English. Each is followed
 * by an attribution, checked separately. Matched against the lowercased
 * sentence.
 */
const CREDIT_OPENINGS = compile(creditData.creditOpenings);

/**
 * Credit lines that stand alone as a whole sentence ("SWR 2021",
 * "Svensktextning.nu", the Chinese Amara.org line).
 */
const WHOLE_SENTENCE_CREDITS = compile(creditData.wholeSentenceCredits);

/**
 * Who the credits in Whisper's training subtitles name: every attribution
 * after one of the openings above in openai/whisper discussion 928 and the
 * Bag of Hallucinations lists, in the form they write it ("the Amara.org
 * community", "ZDF für funk, 2017", "WDR 2021", QTSS, otter.ai), plus Nicolai
 * Winther from real Danish dictation. Matched against the lowercased
 * attribution.
 */
const KNOWN_ATTRIBUTIONS = compile(creditData.knownAttributions);

/** Lowercase words a credit's attribution may hold besides names and numbers. */
const LINKING_WORDS = new Set([
  "the",
  "of",
  "and",
  "community",
  "team",
  "af",
  "og",
  "av",
  "och",
  "von",
  "van",
  "der",
  "des",
  "die",
  "dem",
  "den",
  "für",
  "und",
  "im",
  "auftrag",
  // ZDF's youth channel, written in lowercase: "Untertitel im Auftrag des
  // ZDF für funk, 2017".
  "funk",
  "de",
  "du",
  "la",
  "le",
  "les",
  "et",
  "par",
  "communauté",
  "del",
  "por",
  "comunidad",
  "dalla",
  "comunità",
  "pela",
  "comunidade",
  "door",
  "gemeenschap",
  "przez",
  "społeczność",
]);

/** A credit names a person or an outfit; it does not go on for a sentence. */
const MAX_ATTRIBUTION_WORDS = 7;

/** Strip the punctuation that ends a sentence or wraps a quote. */
const trimSentence = (text) =>
  text
    .trim()
    .replace(/^["'“”‘’«»\-–—\s]+/u, "")
    .replace(/[.!?,;:…。！？，"'“”‘’«»\-–—\s]+$/u, "")
    .trim();

/**
 * Where one sentence ends and the next begins: a line break, a Latin sentence
 * end before white space, or a Chinese one, which takes no space after it.
 * The same as `SENTENCE_BREAK` in `nonSpeechArtifact.ts`.
 */
const SENTENCE_BREAK = /\n+|(?<=[.!?…])\s+|(?<=[。！？])\s*/u;

const isAttributionWord = (word) => {
  const bare = word.replace(/^[("'“‘«]+|[)"'”’»,;:]+$/gu, "");
  if (!bare) return true;
  if (/^[\p{Lu}\p{N}@#&]/u.test(bare)) return true;
  if (/^(?:www\.|https?:)|\.(?:com|org|net|nu|dk|no|se|de|tv)$/u.test(bare)) return true;
  return LINKING_WORDS.has(bare.toLowerCase());
};

/**
 * A sentence lowercased, and the attribution after its credit opening: null
 * when it opens with none. Null altogether for an empty sentence.
 */
function splitCredit(sentence) {
  const original = trimSentence(sentence);
  if (!original) return null;
  // The list writes a straight apostrophe ("d'Amara.org"); a typographic one
  // is the same credit.
  const lower = original.toLowerCase().replace(/[’‘]/gu, "'");
  for (const opening of CREDIT_OPENINGS) {
    const match = opening.exec(lower);
    if (match) return { lower, attribution: original.slice(match[0].length).trim() };
  }
  return { lower, attribution: null };
}

/**
 * Whether one sentence has the shape of a subtitle credit: an opening plus a
 * short attribution of names, numbers and linking words. "Subtitles by Friday
 * would be great." keeps its lowercase "would" and is no credit. A spoken
 * "Transcribed by Sarah Jensen." has the shape too, which is why the shape
 * alone never removes text.
 */
function isCreditSentence(sentence) {
  const credit = splitCredit(sentence);
  if (!credit) return false;
  if (isKnownCreditLine(sentence)) return true;
  if (!credit.attribution) return false;
  const words = credit.attribution.split(/\s+/u);
  if (words.length > MAX_ATTRIBUTION_WORDS) return false;
  return words.every(isAttributionWord);
}

/** Whether one sentence is a credit line Whisper is known to invent. */
function isKnownCreditLine(sentence) {
  const credit = splitCredit(sentence);
  if (!credit) return false;
  if (WHOLE_SENTENCE_CREDITS.some((pattern) => pattern.test(credit.lower))) return true;
  if (!credit.attribution) return false;
  const attribution = credit.attribution.toLowerCase().replace(/[’‘]/gu, "'").replace(/\s+/gu, " ");
  return KNOWN_ATTRIBUTIONS.some((pattern) => pattern.test(attribution));
}

/** The sentences of `text` that hold a letter or a digit. */
function sentencesOf(text) {
  if (typeof text !== "string") return [];
  return text
    .trim()
    .split(SENTENCE_BREAK)
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
}

/** Whether every sentence of `text`, and there is at least one, is credit-shaped. */
function isCreditText(text) {
  const sentences = sentencesOf(text);
  return sentences.length > 0 && sentences.every(isCreditSentence);
}

/** Whether every sentence of `text`, and there is at least one, is a known credit line. */
function isKnownCreditText(text) {
  const sentences = sentencesOf(text);
  return sentences.length > 0 && sentences.every(isKnownCreditLine);
}

/** Whether `text` ends a sentence: `.`, `!`, `?`, `…` or a Chinese stop, then closing quotes. */
function endsSentence(text) {
  return /[.!?…。！？]+["'”’»)]*\s*$/u.test(typeof text === "string" ? text : "");
}

/**
 * The last sentence of `text`, with what came before it. A sentence end is
 * `.`, `!`, `?` or `…` followed by white space, or a Chinese stop. A line
 * break alone is no sentence end: whisper.cpp writes one between segments,
 * and with segment timestamps it wraps a segment at 60 characters, so a
 * break can fall in the middle of a sentence. Returns null when there is no
 * boundary: the whole text is one sentence.
 */
function splitLastSentence(text) {
  const boundary = /[.!?…]+["'”’»)]*\s+|[。！？]+["'”’»)]*\s*/gu;
  let lastEnd = -1;
  let match;
  const body = text.replace(/\s+$/u, "");
  while ((match = boundary.exec(body)) !== null) {
    if (match.index + match[0].length < body.length) lastEnd = match.index + match[0].length;
  }
  if (lastEnd <= 0) return null;
  return { before: body.slice(0, lastEnd), last: body.slice(lastEnd) };
}

/**
 * A sentence Whisper starts itself opens with a capital, or with a letter
 * from a script without case. A full stop before a lower-case word is an
 * abbreviation's ("bl.a. danske tekster af …", "e.g. subtitles by …").
 */
const STARTS_SENTENCE = /^["'“‘«(]*[\p{Lu}\p{Lo}]/u;

/**
 * Remove every known credit line from the end of a transcript that also holds
 * real speech. A transcript that is nothing but a credit is returned as it
 * is; `classifyNonSpeechArtifact` drops that one with its own log reason.
 * A lower-case credit after a full stop stays for the speech-end rule.
 */
function stripTrailingCredit(text) {
  if (typeof text !== "string" || !text) return text;
  let current = text;
  for (;;) {
    const split = splitLastSentence(current);
    if (!split || !STARTS_SENTENCE.test(split.last) || !isKnownCreditLine(split.last)) {
      return current;
    }
    const before = split.before.replace(/\s+$/u, "");
    // Keep the speech even if all that is left of it is punctuation-free.
    if (!/[\p{L}\p{N}]/u.test(before)) return current;
    current = before;
  }
}

module.exports = {
  splitLastSentence,
  stripTrailingCredit,
  isCreditSentence,
  isKnownCreditLine,
  isCreditText,
  isKnownCreditText,
  endsSentence,
};
