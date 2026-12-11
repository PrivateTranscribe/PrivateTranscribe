import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
const { synthesizeWhole, MAX_INPUT_IDS } = require("../../../src/helpers/kokoroWordTimings");
const { sourceWords } = require("../../../src/helpers/kokoroWordTimings");

/**
 * Kokoro tokenizes with truncation at 512 ids, so a text past that loses its
 * end before the model runs. The splitter's estimate keeps texts under it;
 * synthesizeWhole is the backstop when the estimate misses. A fake engine
 * stands in for kokoro-js: one id per character, truncated at 512 the way
 * kokoro-js does it, two frames of audio per id and matching durations, so
 * word timings align exactly. Like Kokoro, it pads each utterance with
 * silence: 325 ms before (the start id) and 450 ms after (the end id).
 */

const SPACE_ID = 16;
const RATE = 24000;
const SAMPLES_PER_FRAME = 600;
const FRAMES_PER_ID = 2;
const LEAD_FRAMES = 13;
const TRAIL_FRAMES = 18;
const SEAM_KEEP_SAMPLES = 0.06 * RATE;

const idOf = (ch: string) => (ch === " " ? SPACE_ID : 20 + (ch.codePointAt(0)! % 150));

class FakeKokoro {
  model: any;
  tokenizer: any;
  static texts: string[] = [];
  constructor(model: any, tokenizer: any) {
    this.model = model;
    this.tokenizer = tokenizer;
  }
  async generate(text: string, options: any) {
    FakeKokoro.texts.push(text);
    // Phonemize as the text itself, then tokenize with truncation, as kokoro-js does.
    const ids = [0, ...Array.from(text, idOf), 0].slice(0, MAX_INPUT_IDS);
    return this.generate_from_ids({ data: ids, dims: [1, ids.length] }, options);
  }
  async generate_from_ids(ids: any, _options: any) {
    const { waveform } = await this.model({ input_ids: ids });
    return { audio: waveform.data, sampling_rate: RATE };
  }
}

function engine() {
  FakeKokoro.texts = [];
  const model = vi.fn(async ({ input_ids }: any) => {
    const count = input_ids.data.length;
    const frames = Array.from({ length: count }, (_, i) =>
      i === 0 ? LEAD_FRAMES : i === count - 1 ? TRAIL_FRAMES : FRAMES_PER_ID
    );
    const total = frames.reduce((a, b) => a + b, 0) * SAMPLES_PER_FRAME;
    // Sound everywhere but the start and end padding.
    const data = new Float32Array(total).fill(0.1);
    data.fill(0, 0, LEAD_FRAMES * SAMPLES_PER_FRAME);
    data.fill(0, total - TRAIL_FRAMES * SAMPLES_PER_FRAME);
    return { waveform: { data }, durations: { data: Float32Array.from(frames) } };
  });
  return new FakeKokoro(model, {});
}

const utteranceSamples = (chars: number) =>
  (chars * FRAMES_PER_ID + LEAD_FRAMES + TRAIL_FRAMES) * SAMPLES_PER_FRAME;

/** The longest run of silence strictly inside the audio, padding at the ends left out. */
function longestInnerSilence(samples: Float32Array) {
  let first = 0;
  while (first < samples.length && samples[first] === 0) first++;
  let last = samples.length - 1;
  while (last > first && samples[last] === 0) last--;
  let longest = 0;
  let run = 0;
  for (let i = first; i <= last; i++) {
    run = samples[i] === 0 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  return longest;
}

const options = { voice: "bm_lewis", speed: 1 };
const sentence = (words: number) =>
  Array.from({ length: words }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}`).join(" ");

describe("Kokoro backstop for a text past the id limit", () => {
  it("makes exactly one generate call for a text under the limit", async () => {
    const tts = engine();
    const text = sentence(40);
    const { audio, wordTimings } = await synthesizeWhole(tts, text, options, {
      withWordTimings: true,
    });
    // One generate for the audio; the per-word phonemizer calls never reach the model.
    expect(tts.model).toHaveBeenCalledTimes(1);
    expect(audio.audio.length).toBe(utteranceSamples(text.length));
    expect(wordTimings).toHaveLength(40);
  });

  it("reads a text past the limit whole, in halves, with timings for every word", async () => {
    const tts = engine();
    const onTooLong = vi.fn();
    const text = sentence(120);
    expect(text.length + 2).toBeGreaterThan(MAX_INPUT_IDS);

    const { audio, wordTimings } = await synthesizeWhole(tts, text, options, {
      withWordTimings: true,
      onTooLong,
    });

    expect(onTooLong).toHaveBeenCalledTimes(1);
    expect(onTooLong.mock.calls[0][0]).toEqual({
      inputIds: 512,
      chars: text.length,
      depth: 0,
      gaveUp: false,
    });
    // The model never runs on the truncated ids; only the halves reach it.
    const halves = tts.model.mock.calls.map(([inputs]: any) => inputs.input_ids.data.length);
    expect(halves).toHaveLength(2);
    // Less the space between the halves, plus a start and an end id each.
    expect(halves.reduce((a: number, b: number) => a + b, 0)).toBe(text.length - 1 + 4);

    // The halves' audio less the padding at the seam: the head keeps 60 ms
    // of its trail and the tail 60 ms of its lead.
    const [headChars, tailChars] = halves.map((ids: number) => ids - 2);
    const seamTrimmed = (TRAIL_FRAMES + LEAD_FRAMES) * SAMPLES_PER_FRAME - 2 * SEAM_KEEP_SAMPLES;
    expect(audio.audio.length).toBe(
      utteranceSamples(headChars) + utteranceSamples(tailChars) - seamTrimmed
    );
    expect(longestInnerSilence(audio.audio)).toBe(2 * SEAM_KEEP_SAMPLES);

    // Every word, in order, at its own place in the text, and time only moves on.
    const words = sourceWords(text);
    expect(wordTimings.map((word: any) => word.text)).toEqual(words.map((word: any) => word.text));
    wordTimings.forEach((word: any, index: number) => {
      expect(text.slice(word.start, word.end)).toBe(word.text);
      expect(word.endTime).toBeGreaterThan(word.startTime);
      if (index) expect(word.startTime).toBeGreaterThanOrEqual(wordTimings[index - 1].endTime);
    });
    expect(wordTimings.at(-1).endTime).toBeLessThanOrEqual(audio.audio.length / RATE);
    // The tail's first word starts where its sound starts in the joined audio.
    const firstTail = wordTimings[sourceWords(text.slice(0, headChars)).length];
    const tailSoundStarts =
      (utteranceSamples(headChars) - TRAIL_FRAMES * SAMPLES_PER_FRAME + 2 * SEAM_KEEP_SAMPLES) /
      RATE;
    expect(Math.abs(firstTail.startTime - tailSoundStarts)).toBeLessThan(0.08);
  });

  it("halves again when a half is still past the limit, and never inside a number", async () => {
    const tts = engine();
    const onTooLong = vi.fn();
    const text = Array.from({ length: 140 }, (_, i) => `n ${(i % 9) + 1} 000`).join(" ");
    const { audio } = await synthesizeWhole(tts, text, options, { onTooLong });

    expect(onTooLong.mock.calls.length).toBeGreaterThan(1);
    const pieces = tts.model.mock.calls.map(([inputs]: any) => inputs.input_ids.data.length);
    expect(Math.max(...pieces)).toBeLessThan(MAX_INPUT_IDS);
    // Every piece the engine read whole adds up to the whole text.
    const spoken = pieces.reduce((a: number, b: number) => a + b - 2, 0);
    expect(spoken).toBe(text.replace(/ +/g, " ").length - (pieces.length - 1));
    expect(audio.audio.length).toBeGreaterThan(0);
    // The texts the engine read, the truncated tries left out: none starts
    // with the "000" of "1 000".
    const read = FakeKokoro.texts.filter((piece) => piece.length + 2 < MAX_INPUT_IDS);
    expect(read).toHaveLength(pieces.length);
    for (const piece of read) expect(piece.startsWith("000")).toBe(false);
  });

  it("warns when it has halved as often as it may and the text is still too long", async () => {
    const tts = engine();
    const onTooLong = vi.fn();
    const text = sentence(120);
    await synthesizeWhole(tts, text, options, { onTooLong, depth: 8 });

    expect(onTooLong).toHaveBeenCalledTimes(1);
    expect(onTooLong.mock.calls[0][0]).toEqual({
      inputIds: 512,
      chars: text.length,
      depth: 8,
      gaveUp: true,
    });
  });

  it("warns when a text too long has no place to cut", async () => {
    const tts = engine();
    const onTooLong = vi.fn();
    // Nothing but spaces before the only word: either half would be empty.
    const text = `${" ".repeat(300)}${"x".repeat(300)}`;
    await synthesizeWhole(tts, text, options, { onTooLong });

    expect(onTooLong).toHaveBeenCalledTimes(1);
    expect(onTooLong.mock.calls[0][0]).toMatchObject({ gaveUp: true, inputIds: 512 });
  });
});

describe("Kokoro's id limit", () => {
  const config = path.join(
    os.homedir(),
    ".cache",
    "PrivateTranscribe",
    "kokoro-models",
    "onnx-community",
    "Kokoro-82M-v1.0-ONNX-timestamped",
    "tokenizer_config.json"
  );

  // Runs where the app has installed the model; CI has none.
  it.skipIf(!fs.existsSync(config))("matches the shipped tokenizer's model_max_length", () => {
    const { model_max_length } = JSON.parse(fs.readFileSync(config, "utf8"));
    expect(MAX_INPUT_IDS).toBe(model_max_length);
  });
});
