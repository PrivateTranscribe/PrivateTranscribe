import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { classifyNonSpeechArtifact } from "../../../src/utils/nonSpeechArtifact";
const Whisper = require("../../../src/helpers/whisper");
const { readPcm } = require("../../../scripts/benchmark-dictation-endings");
const { createWav, scalePcm } = require("../../../scripts/dictation-ending-benchmark-utils");

// CI exercises the real audio, speech detector, parser and final filter with
// the observed engine responses. The opt-in run also decodes every clip.
const real = process.env.PT_TEST_WHISPER_DICTATION === "1";
const model = process.env.PT_DICTATION_MODEL || "large";
const whisper = new Whisper();
const server = whisper.serverManager;
const bytesPerSecond = 32000;
const sentence = "I put the banana in my backpack yesterday.";
const thanks = "Thank you.";
const normalise = (text: string) =>
  text
    .toLowerCase()
    .replace(/[.!?,]/gu, "")
    .trim();

let speech: Buffer;
let closing: Buffer;
let breath: Buffer;
let typing: Buffer;
const pause = Buffer.alloc(4 * bytesPerSecond);

beforeAll(() => {
  // The clips have different sample rates. Convert before concatenating.
  const load = (name: string) => readPcm(path.resolve(`tests/fixtures/dictation/${name}.wav`));
  speech = load("banana").subarray(0, 3.8 * bytesPerSecond);
  closing = load("thank-you");
  breath = load("breath");
  typing = load("typing");
  if (!real) {
    server.ready = true;
    server.process = {};
    server.canConvert = true;
    server._scheduleIdleCheck = vi.fn();
    whisper.currentServerModel = model;
  }
}, 30000);

afterAll(async () => {
  if (real) await server.stop();
});

const cases = [
  {
    name: "short breath",
    parts: () => [breath.subarray(0, 3.8 * bytesPerSecond)],
    raw: thanks,
    expected: "",
  },
  { name: "long breath", parts: () => [breath], raw: thanks, expected: "" },
  {
    name: "loud breath",
    parts: () => [scalePcm(breath, 10)],
    raw: "Undertekster av Nicolai Winther",
    expected: "",
  },
  { name: "typing", parts: () => [typing], raw: "[BANG]", expected: "" },
  { name: "pause before speech", parts: () => [pause, closing], raw: thanks, expected: thanks },
  { name: "pause after speech", parts: () => [closing, pause], raw: thanks, expected: thanks },
  { name: "speech then breath", parts: () => [speech, breath], raw: sentence, expected: sentence },
  { name: "speech then typing", parts: () => [speech, typing], raw: sentence, expected: sentence },
  {
    name: "faint final words",
    parts: () => [speech, scalePcm(closing, 0.025), breath, breath],
    raw: sentence + " " + thanks,
    expected: sentence + " " + thanks,
  },
];

it.each(cases)(
  "$name",
  async ({ parts, raw, expected }) => {
    const cudaDir = process.env.PT_DICTATION_CUDA_DIR;
    if (real && cudaDir) {
      const GpuBinaryManager = require("../../../src/helpers/gpuBinaryManager");
      vi.spyOn(GpuBinaryManager.prototype, "getBinDir").mockReturnValue(path.resolve(cudaDir));
    }
    const pcm = Buffer.concat(parts());
    const wav = createWav(pcm);
    const options = { trimTrailingSilence: true, inputFileName: "dictation.wav" };
    if (!real) server._postInference = vi.fn().mockResolvedValue({ text: raw });
    const result = real
      ? await whisper.transcribeLocalWhisper(wav, { model, ...options })
      : await whisper.transcribeViaServer(
          wav,
          model,
          null,
          null,
          options.inputFileName,
          false,
          options
        );
    if (!result.success) expect(result.message).toBe("No audio detected");
    expect(result.detectedSpeechSeconds).toBeGreaterThanOrEqual(0);
    const verdict = classifyNonSpeechArtifact(result.text, {
      durationSeconds: pcm.length / bytesPerSecond,
      detectedSpeechSeconds: result.detectedSpeechSeconds,
    });
    const delivered = verdict.isArtifact ? "" : result.text || "";
    expect(normalise(delivered)).toBe(normalise(expected));
  },
  real ? 180000 : 30000
);
