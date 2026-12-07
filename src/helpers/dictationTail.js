"use strict";

const { stripTrailingCredit } = require("../utils/subtitleCredit");

/**
 * Remove what Whisper wrote after a dictation's speech had ended.
 *
 * The speech detector marks where speech stops, and the prepared audio keeps
 * a short pad of room sound after that point, so Whisper can hear the speech
 * end. Over that pad Whisper sometimes writes a line nobody said: a subtitle
 * credit ("Danske tekster af Nicolai Winther"), or a stock closing ("Sådan.").
 * In probe decodes of Danish read speech followed by room noise, such an
 * invention came as a segment of its own starting after the speech, while
 * every real segment started before the speech ended.
 *
 * Two passes, each safe on its own:
 * 1. Drop final segments that start at or after the speech end. At least one
 *    segment always stays, so a detector that cut speech short never empties
 *    a dictation.
 * 2. Strip a final sentence that is a subtitle credit. This catches a credit
 *    the decoder put inside the last real segment, and works when no
 *    speech end or no segments are known.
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
    while (keep > 1 && offsetSeconds + Number(segments[keep - 1]?.start) >= speechEndSeconds) {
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
