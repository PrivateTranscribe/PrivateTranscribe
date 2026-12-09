"use strict";

const { stripTrailingCredit, isCreditText } = require("../utils/subtitleCredit");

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
 * 1. Drop final segments that start at or after the speech end AND read as a
 *    credit. At least one segment always stays.
 * 2. Strip a final sentence that is a known invented credit line. This
 *    catches one the decoder put inside the last real segment, and works when
 *    no speech end or no segments are known.
 *
 * `result` is one whisper-server response. Its `text` keeps whisper.cpp's
 * line breaks between segments; the caller normalises white space later.
 */
function cleanDictationTail(result, { speechEndSeconds = null, offsetSeconds = 0 } = {}) {
  if (!result || typeof result.text !== "string") return { result, dropped: null };

  let text = result.text;
  let segments = Array.isArray(result.segments) ? result.segments : null;
  let droppedSegments = 0;

  if (segments && segments.length > 1 && Number.isFinite(speechEndSeconds)) {
    let keep = segments.length;
    while (
      keep > 1 &&
      offsetSeconds + Number(segments[keep - 1]?.start) >= speechEndSeconds &&
      isCreditText(segments[keep - 1]?.text)
    ) {
      keep -= 1;
    }
    if (keep < segments.length) {
      droppedSegments = segments.length - keep;
      segments = segments.slice(0, keep);
      text = segments.map((segment) => `${segment.text ?? ""}\n`).join("");
    }
  }

  const stripped = stripTrailingCredit(text);
  const creditRemoved = stripped !== text;
  if (creditRemoved) {
    text = stripped;
  }

  if (!droppedSegments && !creditRemoved) return { result, dropped: null };

  return {
    result: { ...result, text, ...(segments ? { segments } : {}) },
    dropped: {
      segments: droppedSegments,
      creditRemoved,
      removedChars: result.text.trim().length - text.trim().length,
    },
  };
}

module.exports = { cleanDictationTail };
