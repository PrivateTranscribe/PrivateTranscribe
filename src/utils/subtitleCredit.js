/**
 * Remove a subtitle credit that Whisper wrote after real speech.
 *
 * Whisper learned from subtitled video, where a track often ends with a
 * credit line. Over the silence at the end of a dictation it can write one of
 * those lines after the words the user said: "Det er fint. Danske tekster af
 * Nicolai Winther." `nonSpeechArtifact.ts` drops a transcript that is a credit
 * from start to end; this removes one that trails real speech.
 *
 * Three rules keep real speech safe:
 * - Only the last sentence is looked at, and only when a sentence end
 *   (`.`, `!`, `?`, `…`) or a segment break comes before it. The same words
 *   in the middle of a dictation are never touched.
 * - The whole last sentence has to be the credit: a credit opening plus a
 *   short attribution. Every word of that attribution is a name, a number or
 *   a linking word ("the", "af", "des"), as credits are. "Subtitles by Friday
 *   would be great." keeps its lowercase "would" and stays.
 * - The check does not depend on the detected language. A Danish credit
 *   after English speech goes as well.
 *
 * Sources for the credit forms: real Danish dictations ("Danske
 * tekster af Nicolai Winther"), https://github.com/openai/whisper/discussions/928
 * and the Bag of Hallucinations lists, MIT licence:
 * https://github.com/DSP-AGH/ICASSP2025_Whisper_Hallucination
 */

/**
 * Openings of a credit line. Each is followed by an attribution, checked
 * separately. Matched against the lowercased sentence.
 */
const CREDIT_OPENINGS = [
  // Danish
  /^(?:danske\s+)?(?:under)?tekst(?:er|ning)\s+(?:af|ved)\s+/u,
  /^(?:danske\s+)?(?:under)?tekst(?:er|ning)\s*:\s*/u,
  /^danske\s+tekster\s*:?\s*/u,
  // Norwegian
  /^(?:norsk\s+)?tekst(?:et|ing)\s+(?:av|ved)\s+/u,
  /^norsk\s+tekst(?:ing)?\s*:?\s*/u,
  // Swedish
  /^svensk\s+text(?:ning)?\s*(?:av|:)?\s*/u,
  /^text(?:ning)?\s+av\s+/u,
  // German
  /^untertitel(?:ung)?\s+(?:von|der|des|im\s+auftrag\s+(?:des|der|von)|aufgrund\s+der)\s+/u,
  /^copyright\s+(?=(?:wdr|zdf|swr|ard|ndr|mdr|br|hr|orf|srf)\b)/u,
  // French
  /^sous-titr(?:es|age)(?:\s+(?:réalisés|realises|faits?)\s+(?:par|para|pour))?\s*(?:par\s+)?/u,
  // Dutch
  /^ondertitel(?:s|d|ing)(?:\s+ingediend)?\s+door\s+/u,
  // Spanish, Italian, Portuguese, Polish
  /^subt[ií]tul(?:os|ado)(?:\s+(?:realizados|creados|hechos))?\s+(?:por|de)\s+/u,
  /^sottotitoli(?:\s+(?:creati|e\s+revisione))?\s+(?:dalla|a\s+cura\s+di|di|al)\s+/u,
  /^legendas\s+(?:pela|por)\s+/u,
  /^napisy\s+(?:stworzone|wykonane|robione)\s+przez\s+/u,
  // English
  /^(?:english\s+)?subtitle(?:s|d)?\s+(?:by|from|provided\s+by)\s+/u,
  /^subs\s+by\s+/u,
  /^(?:closed\s+)?caption(?:s|ing|ed)?\s+(?:by|provided\s+by)\s+/u,
  /^transcri(?:ption|bed)\s+by\s+/u,
];

/**
 * Broadcaster tags that stand alone as a whole sentence ("SWR 2021"), and the
 * Amara credit, which names a subtitling site nobody dictates. Matched against
 * the lowercased sentence.
 */
const WHOLE_SENTENCE_CREDITS = [
  /^(?:wdr|zdf|swr|ndr|mdr)\s+\d{4}$/u,
  /^svensktextning(?:\.nu)?$/u,
  /\bamara\.?\s?org\b/u,
];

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
    .replace(/[.!?,;:…"'“”‘’«»\-–—\s]+$/u, "")
    .trim();

const isAttributionWord = (word) => {
  const bare = word.replace(/^[("'“‘«]+|[)"'”’»,;:]+$/gu, "");
  if (!bare) return true;
  if (/^[\p{Lu}\p{N}@#&]/u.test(bare)) return true;
  if (/^(?:www\.|https?:)|\.(?:com|org|net|nu|dk|no|se|de|tv)$/u.test(bare)) return true;
  return LINKING_WORDS.has(bare.toLowerCase());
};

/** Whether one sentence, on its own, is a subtitle credit. */
function isCreditSentence(sentence) {
  const original = trimSentence(sentence);
  if (!original) return false;
  const lower = original.toLowerCase();

  if (WHOLE_SENTENCE_CREDITS.some((pattern) => pattern.test(lower))) return true;

  for (const opening of CREDIT_OPENINGS) {
    const match = opening.exec(lower);
    if (!match) continue;
    const attribution = original.slice(match[0].length).trim();
    if (!attribution) return false;
    const words = attribution.split(/\s+/u);
    if (words.length > MAX_ATTRIBUTION_WORDS) return false;
    return words.every(isAttributionWord);
  }
  return false;
}

/**
 * The last sentence of `text`, with what came before it. A sentence end is
 * `.`, `!`, `?` or `…` followed by white space, or a line break, which
 * whisper.cpp writes between its segments. Returns null when there is no
 * boundary: the whole text is one sentence.
 */
function splitLastSentence(text) {
  const boundary = /(?:[.!?…。]+["'”’»)]*\s+|\s*\n\s*)/gu;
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
 * Remove every subtitle credit from the end of a transcript that also holds
 * real speech. A transcript that is nothing but a credit is returned as it
 * is; `classifyNonSpeechArtifact` drops that one with its own log reason.
 */
function stripTrailingCredit(text) {
  if (typeof text !== "string" || !text) return text;
  let current = text;
  for (;;) {
    const split = splitLastSentence(current);
    if (!split || !isCreditSentence(split.last)) return current;
    const before = split.before.replace(/\s+$/u, "");
    // Keep the speech even if all that is left of it is punctuation-free.
    if (!/[\p{L}\p{N}]/u.test(before)) return current;
    current = before;
  }
}

module.exports = { stripTrailingCredit, isCreditSentence };
