/**
 * Recognise a subtitle credit that Whisper wrote after real speech.
 *
 * Whisper learned from subtitled video, where a track often ends with a
 * credit line. Over the silence at the end of a dictation it can write one of
 * those lines after the words the user said: "Det er fint. Danske tekster af
 * Nicolai Winther." `nonSpeechArtifact.ts` drops a transcript that is a credit
 * from start to end; this module handles one that trails real speech.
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
  /^translated\s+by\s+/u,
];

/**
 * Credit lines that stand alone as a whole sentence ("SWR 2021",
 * "Svensktextning.nu"). Matched against the lowercased sentence.
 */
const WHOLE_SENTENCE_CREDITS = [/^swr\s+\d{4}$/u, /^svensktextning(?:\.nu)?$/u];

/**
 * Who the credits in Whisper's training subtitles name: every attribution
 * after one of the openings above in openai/whisper discussion 928 and the
 * Bag of Hallucinations lists, plus the Danish line seen in real dictation.
 * A credit opening followed by one of these is a known invention. Matched
 * against the lowercased attribution.
 */
const AMARA_LEAD_WORDS = [
  "the",
  "der",
  "de",
  "do",
  "das",
  "di",
  "la",
  "les",
  "par",
  "communauté",
  "comunidad",
  "comunidade",
  "comunità",
  "społeczność",
  "społeczności",
  "soustitres",
  "sous-titres",
  "sottotitoli",
  "canale",
].join("|");

const KNOWN_ATTRIBUTIONS = [
  /^nicolai\s+winther$/u,
  // "the Amara.org community", "der Amara.org-Community", "la communauté
  // de l'Amara.org", "de Amara.org gemeenschap", "comunità Amara.org"
  new RegExp(
    String.raw`^(?:(?:${AMARA_LEAD_WORDS})\s+){0,3}(?:[dl]')?amara\.org(?:[-\s](?:community|gemeenschap))?$`,
    "u"
  ),
  // "Untertitel im Auftrag des ZDF für funk, 2017", "Copyright WDR 2021"
  /^zdf(?:\s+für\s+funk)?,?\s+\d{4}$/u,
  /^wdr\s+\d{4}$/u,
  /^st'?\s*501$/u,
  /^qtss$/u,
  /^stephanie\s+geiges$/u,
  /^(?:https?:\/\/)?(?:www\.)?otter\.ai$/u,
  /^castingwords$/u,
  /^eso(?:,?\s+translat(?:ion|ed)\s+by)?$/u,
  /^(?:the\s+)?imperial\s+news\s+network$/u,
  /^steamteamextra$/u,
  /^muhsen$/u,
  /^nicosubs$/u,
  /^kris\s?brandhagen\.com$/u,
  /^cotter\s+captioning\s+services$/u,
  /^gettranscribed\.com$/u,
  /^subtitle\s+workshop$/u,
  /^fignyafsyakaya$/u,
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

/**
 * A sentence lowercased, and the attribution after its credit opening: null
 * when it opens with none. Null altogether for an empty sentence.
 */
function splitCredit(sentence) {
  const original = trimSentence(sentence);
  if (!original) return null;
  const lower = original.toLowerCase();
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
  const attribution = credit.attribution.toLowerCase().replace(/\s+/gu, " ");
  return KNOWN_ATTRIBUTIONS.some((pattern) => pattern.test(attribution));
}

/** Whether every sentence of `text`, and there is at least one, is credit-shaped. */
function isCreditText(text) {
  if (typeof text !== "string" || !/[\p{L}\p{N}]/u.test(text)) return false;
  return text
    .trim()
    .split(/(?<=[.!?…])\s+/u)
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence))
    .every(isCreditSentence);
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
 * Remove every known credit line from the end of a transcript that also holds
 * real speech. A transcript that is nothing but a credit is returned as it
 * is; `classifyNonSpeechArtifact` drops that one with its own log reason.
 */
function stripTrailingCredit(text) {
  if (typeof text !== "string" || !text) return text;
  let current = text;
  for (;;) {
    const split = splitLastSentence(current);
    if (!split || !isKnownCreditLine(split.last)) return current;
    const before = split.before.replace(/\s+$/u, "");
    // Keep the speech even if all that is left of it is punctuation-free.
    if (!/[\p{L}\p{N}]/u.test(before)) return current;
    current = before;
  }
}

module.exports = { stripTrailingCredit, isCreditSentence, isKnownCreditLine, isCreditText };
