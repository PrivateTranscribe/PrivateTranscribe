"use strict";

const {
  splitLastSentence,
  stripTrailingCredit,
  isCreditText,
  isKnownCreditText,
  endsSentence,
} = require("../utils/subtitleCredit");

/**
 * How long after the detected speech end a credit-shaped segment that is not
 * a known line must start. The detector does miss a short last sentence:
 * real words it missed started 0.04 to 0.21 s after its end, in 15 of 15
 * measured cases, so "Thanks for the report. Transcribed by Sarah Jensen."
 * said quietly would otherwise lose its last sentence. A known credit line
 * needs no margin, since nobody says one.
 */
const UNLISTED_CREDIT_MARGIN_SECONDS = 0.3;

// A breath can become an entire new sentence, sometimes across several
// 60-character segments. Require both a late start and too little actual
// audio for even eight words per second. A few quiet words always stay.
const MIN_TAIL_WORDS = 8;
const MAX_WORDS_PER_SECOND = 8;
const SPEECH_END_TOLERANCE_SECONDS = 0.5;

function findImplausibleEnding(text, segments, speechEnd, duration) {
  if (!segments?.length || !Number.isFinite(speechEnd) || speechEnd <= 0) return null;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const split = splitLastSentence(text);
  if (!split || !/[\p{L}\p{N}]/u.test(split.before) || !/^\p{Lu}/u.test(split.last)) return null;
  const count = split.last.split(/\s+/u).filter((word) => /\p{L}/u.test(word)).length;
  if (count < MIN_TAIL_WORDS) return null;

  // Only trust offsets when the engine's text matches its timestamped lines.
  const lines = segments.map((segment) => segment?.text).join("\n");
  if (lines.trimEnd() !== text.trimEnd()) return null;
  let position = split.before.length;
  for (const [index, segment] of segments.entries()) {
    if (typeof segment?.text !== "string") return null;
    if (position >= segment.text.length) {
      position -= segment.text.length + 1;
      continue;
    }

    const prefix = segment.text.slice(0, position).trimEnd();
    let start = segment.start;
    const kept = segments.slice(0, index);
    if (prefix) {
      // whisper.cpp's "words" can be subwords or punctuation. Locate the
      // sentence exactly, without guessing its time from a character ratio.
      const words = segment.words;
      if (!Array.isArray(words) || words.map((w) => w?.word).join("") !== segment.text) return null;
      let cut = 0;
      let length = 0;
      while (length < prefix.length && cut < words.length) {
        if (typeof words[cut]?.word !== "string") return null;
        length += words[cut++].word.length;
      }
      if (length !== prefix.length || !Number.isFinite(words[cut - 1].end)) return null;
      start = words[cut]?.start;
      kept.push({
        ...segment,
        text: prefix,
        end: words[cut - 1].end,
        words: words.slice(0, cut),
        ...(Array.isArray(segment.tokens) ? { tokens: segment.tokens.slice(0, cut) } : {}),
      });
    }
    if (!Number.isFinite(start) || start < 0 || start < speechEnd - SPEECH_END_TOLERANCE_SECONDS)
      return null;
    if (count <= (duration - start) * MAX_WORDS_PER_SECOND) return null;
    return { segments: kept, text: split.before.trimEnd(), removedText: split.last };
  }
  return null;
}

/**
 * Remove subtitle credits and implausibly fast endings from dictation.
 *
 * Over the silence at the end of a dictation Whisper sometimes writes a line
 * nobody said, such as "Danske tekster af Nicolai Winther". Neither the
 * text nor the timing is enough on its own:
 * - A person can say a sentence shaped like a credit ("Transcribed by Sarah
 *   Jensen"), so text alone may only remove credit lines Whisper is known to
 *   invent.
 * - Whisper can place a real word after the speech detector's end of speech.
 *   On the bundled engine a quiet "Okay." the detector missed came as its own
 *   segment starting after that point, so timing alone would delete speech.
 *
 * The credit checks run first:
 * 1. Drop final segments that read as a credit and were placed after the
 *    speech end. A known credit line goes when it starts at or after the
 *    speech end. Any other credit-shaped segment must start at least
 *    `UNLISTED_CREDIT_MARGIN_SECONDS` after it AND follow a finished
 *    sentence: whisper.cpp wraps segments at 60 characters, so a late
 *    segment can be the tail of a sentence ("The page was automatically" +
 *    " translated by Google."). At least one segment always stays.
 *
 *    The timing rests on how little audio `prepareSpeechPcm` keeps after the
 *    speech end: at most 0.5 s in tail mode and 1.0 s in cleanup mode (less
 *    when the recording stops sooner). Probe dictations ending in silence
 *    had exactly that in 83 of 83 and 243 of 243 cases, and
 *    dictationSpeech.test.ts pins it. In tail mode an unlisted credit is
 *    therefore caught only in the last 0.2 s. Keep more audio, and the rule
 *    can reach more speech the detector missed.
 * 2. Strip a final sentence that is a known invented credit line after a
 *    sentence end. This catches one the decoder put inside the last real
 *    segment, and works when no speech end or no segments are known.
 *
 * `result` is one whisper-server response. Its `text` keeps whisper.cpp's
 * line breaks between segments; the caller normalises white space later.
 */
function cleanDictationTail(
  result,
  { speechEndSeconds = null, offsetSeconds = 0, durationSeconds = null } = {}
) {
  if (!result || typeof result.text !== "string")
    return { result, dropped: null, removedText: null };

  let text = result.text;
  let segments = Array.isArray(result.segments) ? result.segments : null;
  let droppedSegments = 0;

  if (segments && segments.length > 1 && Number.isFinite(speechEndSeconds)) {
    let keep = segments.length;
    while (keep > 1) {
      const segment = segments[keep - 1];
      const start = offsetSeconds + Number(segment?.start);
      if (!(start >= speechEndSeconds)) break;
      if (!isCreditText(segment?.text)) break;
      if (!isKnownCreditText(segment?.text)) {
        if (!(start >= speechEndSeconds + UNLISTED_CREDIT_MARGIN_SECONDS)) break;
        const before = segments
          .slice(0, keep - 1)
          .map((kept) => kept?.text ?? "")
          .join("");
        if (!endsSentence(before)) break;
      }
      keep -= 1;
    }
    if (keep < segments.length) {
      droppedSegments = segments.length - keep;
      segments = segments.slice(0, keep);
      text = segments.map((segment) => `${segment.text ?? ""}\n`).join("");
    }
  }

  const unstripped = text;
  const stripped = stripTrailingCredit(text);
  const creditRemoved = stripped !== text;
  if (creditRemoved) {
    text = stripped;
  }

  const ending = findImplausibleEnding(
    text,
    segments,
    Number.isFinite(speechEndSeconds) ? speechEndSeconds - offsetSeconds : null,
    durationSeconds
  );
  if (!droppedSegments && !creditRemoved && !ending)
    return { result, dropped: null, removedText: null };

  // Keep the removed words in transcript order for the debug log.
  const droppedText = droppedSegments
    ? result.segments
        .slice(segments.length)
        .map((segment) => segment?.text ?? "")
        .join(" ")
    : "";
  const strippedText = creditRemoved ? unstripped.slice(stripped.length) : "";
  const removedText = `${ending?.removedText || ""} ${strippedText} ${droppedText}`
    .replace(/\s+/gu, " ")
    .trim();
  if (ending) {
    droppedSegments += segments.length - ending.segments.length;
    segments = ending.segments;
    text = ending.text;
  }

  return {
    result: { ...result, text, ...(segments ? { segments } : {}) },
    dropped: {
      segments: droppedSegments,
      creditRemoved,
      removedChars: result.text.trim().length - text.trim().length,
    },
    removedText,
  };
}

module.exports = { cleanDictationTail };
