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
 * speech detector or, when unavailable, the recording's length to corroborate it.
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
    .replace(/[.!?,;:…。！？，"'“”‘’«»\-–—\s]+$/u, "")
    .trim();

/**
 * Where one sentence ends and the next begins: a line break, a Latin sentence
 * end before white space, or a Chinese one, which takes no space after it.
 * The same as `SENTENCE_BREAK` in `subtitleCredit.js`.
 */
const SENTENCE_BREAK = /\n+|(?<=[.!?…])\s+|(?<=[。！？])\s*/u;

/** Whether one sentence is a known credit line. Mirrors `isKnownCreditLine`. */
const isKnownCreditLine = (sentence: string) => {
  const original = trimSentence(sentence);
  if (!original) return false;
  // The list writes a straight apostrophe ("d'Amara.org"); a typographic one
  // is the same credit.
  const lower = original.toLowerCase().replace(/[’‘]/gu, "'");
  if (WHOLE_SENTENCE_CREDITS.some((pattern) => pattern.test(lower))) return true;
  for (const opening of CREDIT_OPENINGS) {
    const match = opening.exec(lower);
    if (!match) continue;
    const attribution = lower.slice(match[0].length).trim().replace(/\s+/gu, " ");
    return KNOWN_ATTRIBUTIONS.some((pattern) => pattern.test(attribution));
  }
  return false;
};

/**
 * The longest known credit line, the French Amara.org one, is 10 words. One
 * line longer than this is speech, which keeps the check below linear in the
 * length of the transcript.
 */
const MAX_CREDIT_LINE_WORDS = 16;

/**
 * Whether a sentence is one or more known credit lines back to back. The
 * local engine joins its segments with a space, so a credit Whisper wrote
 * many times over a long silence arrives with no full stop between the
 * copies. Only positions a credit line already reached are tried, so real
 * speech fails after a few checks.
 */
const isKnownCreditRun = (sentence: string) => {
  const words = sentence.trim().split(/\s+/u);
  const reached = new Array<boolean>(words.length + 1).fill(false);
  reached[0] = true;
  for (let start = 0; start < words.length; start += 1) {
    if (!reached[start]) continue;
    const last = Math.min(words.length, start + MAX_CREDIT_LINE_WORDS);
    for (let end = start + 1; end <= last; end += 1) {
      if (!reached[end] && isKnownCreditLine(words.slice(start, end).join(" "))) {
        reached[end] = true;
      }
    }
  }
  return reached[words.length];
};

/**
 * Phrases whisper emits in place of silence.
 *
 * Dropping one costs a user who really did dictate exactly these words, so the
 * list stays short, is only ever applied to a transcript that is nothing else,
 * and only when the timing makes that phrase unlikely.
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
 * Allow four seconds of speech for a short phrase. Pauses before and after
 * the words do not count when a local detector measured speech.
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
  {
    durationSeconds,
    detectedSpeechSeconds,
  }: {
    durationSeconds?: number | null;
    detectedSpeechSeconds?: number | null;
  } = {}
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
    .split(SENTENCE_BREAK)
    .filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
  if (sentences.length > 0 && sentences.every(isKnownCreditRun)) {
    return { isArtifact: true, reason: "subtitle-credit" };
  }

  if (STOCK_PHRASES.has(normalized)) {
    // Zero is a completed detection with no speech. A missing measurement
    // (cloud provider or failed detector) retains the recording-length rule.
    const measured =
      typeof detectedSpeechSeconds === "number" &&
      Number.isFinite(detectedSpeechSeconds) &&
      detectedSpeechSeconds >= 0;
    const seconds = measured ? detectedSpeechSeconds : durationSeconds;
    if (
      (measured && seconds === 0) ||
      (typeof seconds === "number" && seconds >= STOCK_PHRASE_MIN_DURATION_SECONDS)
    ) {
      return { isArtifact: true, reason: "stock-phrase" };
    }
  }

  return NOT_AN_ARTIFACT;
}
