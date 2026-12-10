/**
 * Recognise a transcript that is not something the user said.
 *
 * Whisper cannot answer "nothing was spoken". Given breath, a fan, keyboard
 * noise or an open microphone in a quiet room, it returns one of a few things
 * it was trained on from subtitle tracks: an annotation ("[Music]", "[BANG]"),
 * a credit line ("Subtitles by the Amara.org community"), or a stock phrase
 * off the end of a video ("Thank you.", "Thanks for watching!", "You").
 *
 * Measured on this repo's own pipeline: 8 seconds of faint breath produced
 * "Thank you." with no_speech_prob 0.00 and avg_logprob -0.03, while real
 * speech through the same path scored no_speech_prob 0.56. The engine is more
 * confident in the invention than in the truth, so no decode threshold
 * separates them and no microphone level does either - faint breath and quiet
 * speech sit at the same amplitude. The text itself is the only signal left.
 *
 * The rules below need different amounts of evidence because they carry
 * different risks. Nobody dictates an annotation, so one is dropped on sight.
 * A credit is dropped only when it names who Whisper's training subtitles
 * name, because a person can say "Subtitles by Friday would be great." A
 * short stock phrase IS something a person might say, so that needs the
 * recording's length to corroborate it.
 */

import creditData from "../config/subtitleCredits.json";

/** Whisper's own subtitle annotations. */
const ANNOTATION_ONLY = /^[([][^)\]]*[)\]]$/;

/** No letter or digit anywhere - a transcript of ".", "..." or "-". */
const NO_WORDS = /^[^\p{L}\p{N}]+$/u;

/**
 * Subtitle credits Whisper is known to invent: a credit opening plus an
 * attribution its training subtitles name ("Subtitles by the Amara.org
 * community", "Danske tekster af Nicolai Winther"), or a whole known line
 * ("SWR 2021"). The list is shared with `subtitleCredit.js`, which removes
 * the same lines from the end of real speech in the main process.
 */
const compile = (sources: string[]) => sources.map((source) => new RegExp(source, "u"));
const CREDIT_OPENINGS = compile(creditData.creditOpenings);
const WHOLE_SENTENCE_CREDITS = compile(creditData.wholeSentenceCredits);
const KNOWN_ATTRIBUTIONS = compile(creditData.knownAttributions);

/** Strip the punctuation that ends a sentence or wraps a quote. */
const trimSentence = (text: string) =>
  text
    .trim()
    .replace(/^["'“”‘’«»\-–—\s]+/u, "")
    .replace(/[.!?,;:…"'“”‘’«»\-–—\s]+$/u, "")
    .trim();

/** Whether one sentence is a known credit line. Mirrors `isKnownCreditLine`. */
const isKnownCreditLine = (sentence: string) => {
  const original = trimSentence(sentence);
  if (!original) return false;
  const lower = original.toLowerCase();
  if (WHOLE_SENTENCE_CREDITS.some((pattern) => pattern.test(lower))) return true;
  for (const opening of CREDIT_OPENINGS) {
    const match = opening.exec(lower);
    if (!match) continue;
    const attribution = original.slice(match[0].length).trim().toLowerCase().replace(/\s+/gu, " ");
    return KNOWN_ATTRIBUTIONS.some((pattern) => pattern.test(attribution));
  }
  return false;
};

/** A credit line runs to about a dozen words, so a run past four is speech. */
const MAX_CREDIT_RUN_WORDS = 48;

/**
 * Whether a sentence is one or more known credit lines back to back. The
 * local engine joins its segments with a space, so a credit Whisper wrote
 * twice arrives without a full stop between the two.
 */
const isKnownCreditRun = (sentence: string) => {
  const words = sentence.trim().split(/\s+/u);
  if (words.length > MAX_CREDIT_RUN_WORDS) return false;
  const fromIndex = new Map<number, boolean>();
  const runFrom = (start: number): boolean => {
    if (start === words.length) return true;
    const known = fromIndex.get(start);
    if (known !== undefined) return known;
    let result = false;
    for (let end = start + 1; end <= words.length && !result; end += 1) {
      result = isKnownCreditLine(words.slice(start, end).join(" ")) && runFrom(end);
    }
    fromIndex.set(start, result);
    return result;
  };
  return runFrom(0);
};

/**
 * Phrases whisper emits in place of silence.
 *
 * Dropping one costs a user who really did dictate exactly these words, so the
 * list stays short, is only ever applied to a transcript that is nothing else,
 * and only when the recording was too long to plausibly contain only them.
 * Danish sits alongside English because dictation here is not English-only.
 */
const STOCK_PHRASES = new Set([
  // English
  "you",
  "so",
  "okay",
  "thanks",
  "thank you",
  "thank you very much",
  "thank you so much",
  "thanks a lot",
  "thanks for watching",
  "thank you for watching",
  "please subscribe",
  "subscribe to my channel",
  "bye",
  "bye bye",
  "goodbye",
  // Danish
  "tak",
  "mange tak",
  "tak for det",
  "tak fordi du så med",
  "farvel",
]);

/**
 * A recording longer than this that produced nothing but a stock phrase was
 * not a person saying that phrase. Someone dictating "thank you" is done in
 * about a second; the rest is silence whisper filled in. Four seconds leaves
 * generous room for a slow start and a late hotkey release.
 */
export const STOCK_PHRASE_MIN_DURATION_SECONDS = 4;

/** Strip the punctuation and casing that separate "Thank you." from "thank you". */
const normalize = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/^["'“”‘’\-–—\s]+/, "")
    .replace(/[.!?,;:…"'“”‘’\-–—\s]+$/, "")
    .replace(/\s+/g, " ")
    .trim();

export interface NonSpeechArtifactCheck {
  isArtifact: boolean;
  /** Which rule fired, for the log line that explains a dropped dictation. */
  reason: "annotation" | "no-words" | "subtitle-credit" | "stock-phrase" | null;
}

const NOT_AN_ARTIFACT: NonSpeechArtifactCheck = { isArtifact: false, reason: null };

export function classifyNonSpeechArtifact(
  text: string | null | undefined,
  { durationSeconds }: { durationSeconds?: number | null } = {}
): NonSpeechArtifactCheck {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return NOT_AN_ARTIFACT;

  // None of these three is ever dictation, whatever the recording's length, so
  // they need no corroboration.
  if (ANNOTATION_ONLY.test(trimmed)) {
    return { isArtifact: true, reason: "annotation" };
  }
  if (NO_WORDS.test(trimmed)) {
    return { isArtifact: true, reason: "no-words" };
  }

  const normalized = normalize(trimmed);
  // Each sentence or line is checked on its own, and every one must be a
  // known credit. A credit next to anything else is speech.
  const sentences = trimmed
    .split(/\n+|(?<=[.!?…。])\s+/u)
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
  if (sentences.length > 0 && sentences.every(isKnownCreditRun)) {
    return { isArtifact: true, reason: "subtitle-credit" };
  }

  if (
    STOCK_PHRASES.has(normalized) &&
    typeof durationSeconds === "number" &&
    durationSeconds >= STOCK_PHRASE_MIN_DURATION_SECONDS
  ) {
    return { isArtifact: true, reason: "stock-phrase" };
  }

  return NOT_AN_ARTIFACT;
}
