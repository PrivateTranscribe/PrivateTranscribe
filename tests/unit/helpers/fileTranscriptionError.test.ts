import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const {
  describeFileTranscriptionError,
  NO_AUDIO_MESSAGE,
  UNREADABLE_MESSAGE,
} = require("../../../src/helpers/fileTranscriptionError");
const { getFFmpegPath } = require("../../../src/helpers/ffmpegUtils");
const WhisperServerManager = require("../../../src/helpers/whisperServer");

// The tails convertToWav threw on Windows with the bundled FFmpeg 6.1.1, as the
// file path converts them (noise reduction on), shortened. Each names the temp
// file, and with it the user's account name.
const NO_STREAM =
  "FFmpeg exited with code 4294967274: vendor_id       : [0][0][0][0]\n" +
  "Output #0, wav, to 'C:\Users\Søren\AppData\Local\Temp\whisper-output-1.wav':\n" +
  "[out#0/wav @ 00000192bb2be480] Output file does not contain any stream\n" +
  "Error opening output files: Invalid argument";
const NOT_AUDIO =
  "FFmpeg exited with code 4294967274: [mp3 @ 000001a570bfbdc0] Format mp3 detected only with low score of 1, misdetection possible!\n" +
  "Error opening input file C:\Users\Søren\AppData\Local\Temp\whisper-input-1.mp3.\n" +
  "Error opening input files: Invalid argument";

describe("describeFileTranscriptionError", () => {
  it("names a file without an audio track instead of showing FFmpeg's log", () => {
    expect(describeFileTranscriptionError(NO_STREAM)).toBe(NO_AUDIO_MESSAGE);
    expect(
      describeFileTranscriptionError(
        "FFmpeg exited with code 1: Output file #0 does not contain any stream"
      )
    ).toBe(NO_AUDIO_MESSAGE);
  });

  it.each([
    NOT_AUDIO,
    "FFmpeg exited with code 1: [matroska,webm @ 0x1] EBML header parsing failed",
    "FFmpeg conversion produced empty output file",
    "FFmpeg conversion produced no output file",
  ])("says a file FFmpeg could not read is unreadable: %j", (message) => {
    expect(describeFileTranscriptionError(message)).toBe(UNREADABLE_MESSAGE);
  });

  it.each([
    'Whisper model "turbo" not downloaded. Please download it from Settings.',
    "FFmpeg not found - required for audio conversion",
    "FFmpeg process error: spawn EPERM",
    "whisper-server request failed: socket hang up",
  ])("keeps every other message as it was: %j", (message) => {
    expect(describeFileTranscriptionError(message)).toBe(message);
  });

  it("keeps the old fallback for an error without a message", () => {
    expect(describeFileTranscriptionError(undefined)).toBe("File transcription failed");
  });
});

const ffmpegPath = (() => {
  try {
    return getFFmpegPath();
  } catch {
    return null;
  }
})();

// The same conversion the file path runs, on files FFmpeg really refuses.
describe.runIf(ffmpegPath)("file conversion failures from the real FFmpeg", () => {
  let dir = "";
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-file-error-"));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const convertError = async (input: Buffer, name: string) => {
    const manager = new WhisperServerManager();
    try {
      await manager._convertToWav(input, name, { channels: 1, noiseReduction: true });
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("conversion unexpectedly succeeded");
  };

  it("turns a video without sound into the no-audio message", async () => {
    const video = path.join(dir, "screen recording.mp4");
    execFileSync(ffmpegPath, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:d=1",
      "-c:v",
      "mpeg4",
      "-y",
      video,
    ]);

    const raw = await convertError(fs.readFileSync(video), "screen recording.mp4");
    expect(raw).toMatch(/^FFmpeg exited with code/);
    expect(describeFileTranscriptionError(raw)).toBe(NO_AUDIO_MESSAGE);
  }, 30000);

  it("turns a text file named .mp3 into the unreadable message", async () => {
    const raw = await convertError(Buffer.from("these are notes, not audio\n"), "møde.mp3");
    expect(raw).toMatch(/^FFmpeg exited with code/);
    expect(describeFileTranscriptionError(raw)).toBe(UNREADABLE_MESSAGE);
  }, 30000);
});
