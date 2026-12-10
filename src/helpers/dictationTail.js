"use strict";

const {
  stripTrailingCredit,
  isCreditText,
  isKnownCreditText,
  endsSentence,
} = require("../utils/subtitleCredit");

/**
 * How long after the detected speech end a segment must start to count as
 * written over the silence. Real words the detector missed started 0.04 to
 * 0.21 s after it on Turbo and Large v3 (15 of 15 such segments), and the
 * pad after the speech end is 0.5 s or more, so an invented line written
 * over that pad still starts past this.
 */
const LATE_MARGIN_SECONDS = 0.3;

/**
 * Remove a subtitle credit Whisper wrote after a dictation's speech had ended.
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
 * Two passes:
 * 1. Drop final segments that start at least `LATE_MARGIN_SECONDS` after the
 *    speech end AND read as a credit. A segment that is not a known credit
 *    line must also follow a finished sentence: whisper.cpp wraps segments
 *    at 60 characters, so a late segment can be the tail of a sentence
 *    ("The page was automatically" + " translated by Google."). At least one
 *    segment always stays.
 * 2. Strip a final sentence that is a known invented credit line after a
 *    sentence end. This catches one the decoder put inside the last real
 *    segment, and works when no speech end or no segments are known.
 *
 * `result` is one whisper-server response. Its `text` keeps whisper.cpp's
 * line breaks between segments; the caller normalises white space later.
 */
function cleanDictationTail(result, { speechEndSeconds = null, offsetSeconds = 0 } = {}) {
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
      if (!(start >= speechEndSeconds + LATE_MARGIN_SECONDS)) break;
      if (!isCreditText(segment?.text)) break;
      if (!isKnownCreditText(segment?.text)) {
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

  if (!droppedSegments && !creditRemoved) return { result, dropped: null, removedText: null };

  // What was cut, for a debug log line: the stripped credit, then the
  // dropped segments, in the order Whisper wrote them.
  const droppedText = droppedSegments
    ? result.segments
        .slice(segments.length)
        .map((segment) => segment?.text ?? "")
        .join(" ")
    : "";
  const strippedText = creditRemoved ? unstripped.slice(stripped.length) : "";
  const removedText = `${strippedText} ${droppedText}`.replace(/\s+/gu, " ").trim();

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
