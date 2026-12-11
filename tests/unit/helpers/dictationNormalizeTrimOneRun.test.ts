import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const WhisperServerManager = require("../../../src/helpers/whisperServer");
const runner = require("../../../src/helpers/dictationSpeechRunner");
const debugLogger = require("../../../src/helpers/debugLogger");
const { convertToWav } = require("../../../src/helpers/ffmpegUtils");
const { NORMALIZATION_FILTER } = require("../../../src/helpers/dictationSpeech");
const {
  parseWavPcmInfo,
  createPcm16WavBuffer,
  getTrailingSilenceFilters,
} = require("../../../src/helpers/wavPcm");

afterEach(() => vi.restoreAllMocks());

function pcmOf(file: string): Buffer {
  const wav = fs.readFileSync(file);
  const info = parseWavPcmInfo(wav);
  return wav.subarray(info.dataOffset, info.dataOffset + info.dataSize);
}

/** What the speech detector hands back for a dictation with a long pause. */
function cleanupResult(pcm: Buffer) {
  return { available: true, mode: "cleanup", pcm, regions: 2, speechEndSample: 16000 };
}

function countFfmpegRuns() {
  const debug = vi.spyOn(debugLogger, "debug");
  return () => debug.mock.calls.filter(([message]) => message === "Converting audio with FFmpeg");
}

/** The old way: normalise in one ffmpeg run, then trim in another. */
async function twoRuns(pcm: Buffer): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-two-runs-"));
  try {
    const speech = path.join(dir, "speech.wav");
    const balanced = path.join(dir, "balanced.wav");
    const trimmed = path.join(dir, "trimmed.wav");
    fs.writeFileSync(speech, createPcm16WavBuffer(pcm));
    await convertToWav(speech, balanced, { audioFilters: [NORMALIZATION_FILTER] });
    await convertToWav(balanced, trimmed, { audioFilters: getTrailingSilenceFilters() });
    return fs.readFileSync(trimmed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// A dictation with a long pause is cut down to its speech, then normalised and
// trimmed. One ffmpeg run does both, with the same audio as two runs gave.
describe("dictation normalise and trim", () => {
  const input = fs.readFileSync("tests/fixtures/dictation/banana.wav");
  const speech = Buffer.concat([
    pcmOf("tests/fixtures/dictation/banana.wav"),
    Buffer.alloc(16000 * 2 * 2),
    pcmOf("tests/fixtures/dictation/thank-you.wav"),
    Buffer.alloc(16000 * 2 * 2),
  ]);

  it("normalises and trims in one run, with the same audio as two", async () => {
    const expected = await twoRuns(speech);
    vi.spyOn(runner, "prepareDictationSpeech").mockResolvedValue(cleanupResult(speech));
    const runs = countFfmpegRuns();
    const stageTimings: Record<string, unknown> = {};

    const result = await new WhisperServerManager()._convertToWav(input, "speech.webm", {
      speechCleanup: true,
      trimTrailingSilence: true,
      stageTimings,
    });

    expect(result.equals(expected)).toBe(true);
    // The recording to WAV, then normalise and trim together.
    expect(runs()).toHaveLength(2);
    expect(stageTimings).toMatchObject({ speechMode: "cleanup" });
    expect(Object.keys(stageTimings)).toEqual(
      expect.arrayContaining(["conversionMs", "speechDetectionMs", "speechNormalizeMs", "trimMs"])
    );
  });

  it("keeps the normalised audio untrimmed when the trim empties it", async () => {
    const quiet = Buffer.alloc(16000 * 2 * 2);
    vi.spyOn(runner, "prepareDictationSpeech").mockResolvedValue(cleanupResult(quiet));
    const runs = countFfmpegRuns();

    const result = await new WhisperServerManager()._convertToWav(input, "speech.webm", {
      speechCleanup: true,
      trimTrailingSilence: true,
    });

    expect(parseWavPcmInfo(result).dataSize).toBe(quiet.length);
    // The trim is not run a second time on audio it already emptied.
    expect(runs()).toHaveLength(3);
  });

  it("hands back the empty result for a silent long-session chunk", async () => {
    vi.spyOn(runner, "prepareDictationSpeech").mockResolvedValue(
      cleanupResult(Buffer.alloc(16000 * 2 * 2))
    );

    const result = await new WhisperServerManager()._convertToWav(input, "speech.webm", {
      speechCleanup: true,
      trimTrailingSilence: true,
      dropSilentResult: true,
    });

    expect(parseWavPcmInfo(result)?.dataSize ?? 0).toBe(0);
  });
});
