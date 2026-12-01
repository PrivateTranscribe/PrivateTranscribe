/**
 * What the Transcribe page says when a file cannot be converted for Whisper.
 *
 * convertToWav (ffmpegUtils.js) rejects with the last 500 characters of
 * FFmpeg's own output: stream metadata, library versions and the temp file
 * path, which holds the user's Windows account name. The dictation handler has
 * turned that into a sentence since isAudioConversionFailure was added, but the
 * file handler passed it straight to the page, so a video without sound or a
 * file that is not really audio showed a wall of FFmpeg log in the error panel
 * and the toast.
 *
 * Only the two FFmpeg failures that say something about the file are
 * rephrased. Everything else, such as a missing model, keeps its own message.
 */

// The ways convertToWav reports that FFmpeg ran and could not use the file.
const FFMPEG_FILE_FAILURE = /FFmpeg (exited with code|conversion produced)/;
// FFmpeg's verdict on a file with no audio stream, such as a silent screen
// recording: the WAV output has nothing to carry. FFmpeg 6 writes "Output file
// does not contain any stream", older builds "Output file #0 does not ...".
const NO_AUDIO_STREAM = /does not contain any stream/i;

const NO_AUDIO_MESSAGE = "This file has no audio track, so there is nothing to transcribe.";
const UNREADABLE_MESSAGE =
  "This file could not be read as audio or video. It may be damaged, or not the format its name says.";

function describeFileTranscriptionError(message) {
  const text = typeof message === "string" ? message : "";
  if (FFMPEG_FILE_FAILURE.test(text)) {
    return NO_AUDIO_STREAM.test(text) ? NO_AUDIO_MESSAGE : UNREADABLE_MESSAGE;
  }
  return text || "File transcription failed";
}

module.exports = { describeFileTranscriptionError, NO_AUDIO_MESSAGE, UNREADABLE_MESSAGE };
