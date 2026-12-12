import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
const { prepareSpeechPcm, MODEL_SHA256 } = require("../../../src/helpers/dictationSpeech");
const {
  prepareDictationSpeech,
  prewarmDictationSpeech,
  resolveSpeechModelPath,
} = require("../../../src/helpers/dictationSpeechRunner");
const { readPcm } = require("../../../scripts/benchmark-dictation-endings");
const { scalePcm } = require("../../../scripts/dictation-ending-benchmark-utils");

const SR = 16000;
const audio = (seconds: number) => Buffer.alloc(seconds * SR * 2, 10);

describe("dictation speech boundaries", () => {
  it("preserves all audio when no speech was detected", () => {
    const pcm = audio(10);
    const result = prepareSpeechPcm(pcm, []);
    expect(result.mode).toBe("unchanged");
    expect(result.pcm).toBe(pcm);
  });
  it("trims a short noise tail without changing speech or interior timing", () => {
    const pcm = audio(10);
    const prepared = prepareSpeechPcm(pcm, [{ start: SR, end: 9 * SR }]);
    expect(prepared.mode).toBe("tail");
    expect(prepared.pcm.length).toBe(9.5 * SR * 2);
    expect(prepared.pcm.equals(pcm.subarray(0, 9.5 * SR * 2))).toBe(true);
    // The tail keeps the original timing, so speech ends where it did.
    expect(prepared.speechEndSample).toBe(9 * SR);
  });
  it("merges padded overlaps so one word cannot be copied twice", () => {
    const pcm = audio(15);
    const prepared = prepareSpeechPcm(pcm, [
      { start: SR, end: 3 * SR },
      { start: 3.5 * SR, end: 6 * SR },
    ]);
    expect(prepared.mode).toBe("cleanup");
    expect(prepared.regions).toBe(1);
    expect(prepared.pcm.length).toBe(6.5 * SR * 2);
    expect(
      prepared.pcm.subarray(0, 6 * SR * 2).equals(pcm.subarray(0.5 * SR * 2, 6.5 * SR * 2))
    ).toBe(true);
    // Speech ended at 6 s; the copy starts at 0.5 s.
    expect(prepared.speechEndSample).toBe(5.5 * SR);
  });
  it("retains padded speech on both sides of a long pause", () => {
    const pcm = audio(20);
    const prepared = prepareSpeechPcm(pcm, [
      { start: SR, end: 3 * SR },
      { start: 16 * SR, end: 19 * SR },
    ]);
    const expected = Buffer.concat([
      pcm.subarray(0.5 * SR * 2, 3.5 * SR * 2),
      Buffer.alloc(SR),
      pcm.subarray(15.5 * SR * 2, 19.5 * SR * 2),
      Buffer.alloc(SR),
    ]);
    expect(prepared.mode).toBe("cleanup");
    expect(prepared.pcm.equals(expected)).toBe(true);
    // 3 s of the first region, 0.5 s of added silence, then 15.5 s to 19 s of
    // the second: speech ends 7 s into the prepared audio.
    expect(prepared.speechEndSample).toBe(7 * SR);
  });
  it.each([
    // dictationTail.js drops a credit-shaped segment that starts after the
    // speech end. Its exposure to real speech the detector missed is the
    // audio kept after that point, so these two numbers are its assumption.
    { name: "tail", regions: [{ start: SR, end: 9 * SR }], total: 10, after: 0.5 },
    { name: "cleanup", regions: [{ start: SR, end: 4 * SR }], total: 10, after: 1.0 },
    {
      name: "cleanup",
      regions: [
        { start: SR, end: 3 * SR },
        { start: 16 * SR, end: 19 * SR },
      ],
      total: 20,
      after: 1.0,
    },
  ])("keeps $after s after the speech end in $name mode", ({ name, regions, total, after }) => {
    const prepared = prepareSpeechPcm(audio(total), regions);
    expect(prepared.mode).toBe(name);
    expect(prepared.pcm.length / 2 - prepared.speechEndSample).toBe(after * SR);
  });
  it.each([
    { start: -1, end: SR },
    { start: SR, end: 0 },
    { start: 0, end: 21 * SR },
  ])("rejects invalid detector boundaries instead of slicing silently", (region) => {
    expect(() => prepareSpeechPcm(audio(20), [region])).toThrow("boundaries");
  });
});

describe("bundled speech detector", () => {
  it("keeps a faint final thank-you without extending the same sentence into breath or typing", async () => {
    const fixture = (name: string) => readPcm(path.resolve(`tests/fixtures/dictation/${name}.wav`));
    const spoken = fixture("banana").subarray(0, 3.8 * SR * 2);
    const thanks = scalePcm(fixture("thank-you"), 0.025);
    const breath = fixture("breath");
    const quiet = await prepareDictationSpeech(Buffer.concat([spoken, thanks, breath, breath]));
    expect(quiet.available).toBe(true);
    expect(quiet.pcm.includes(thanks)).toBe(true);
    expect(quiet.pcm.length).toBeLessThan(7 * SR * 2);
    for (const noise of [breath, fixture("typing")]) {
      const prepared = await prepareDictationSpeech(Buffer.concat([spoken, noise]));
      expect(prepared.available).toBe(true);
      expect(prepared.pcm.length).toBeLessThan(4 * SR * 2);
    }
  }, 20000);

  it("ships the pinned model and configures it as a packaged resource", () => {
    const file = resolveSpeechModelPath();
    expect(file).toBeTruthy();
    expect(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")).toBe(
      MODEL_SHA256
    );
    const config = JSON.parse(fs.readFileSync("electron-builder.json", "utf8"));
    expect(config.extraResources).toContainEqual({
      from: "resources/models/silero-vad.onnx",
      to: "models/silero-vad.onnx",
    });
  });
  it("detects real speech in a process without blocking the event loop", async () => {
    const pcm = readPcm(path.resolve("tests/fixtures/dictation/banana.wav"));
    let timerRan = false;
    const timer = setTimeout(() => {
      timerRan = true;
    }, 0);
    const result = await prepareDictationSpeech(pcm);
    clearTimeout(timer);
    expect(timerRan).toBe(true);
    expect(result.available).toBe(true);
    expect(result.regions).toBeGreaterThan(0);
    expect(result.pcm.length).toBeGreaterThan(3 * SR * 2);
    // The speech end crosses the process boundary and lies inside the audio.
    expect(Number.isInteger(result.speechEndSample)).toBe(true);
    expect(result.speechEndSample).toBeGreaterThan(0);
    expect(result.speechEndSample).toBeLessThanOrEqual(result.pcm.length / 2);
  });
  it("gives the same result from a process started ahead of the dictation", async () => {
    const pcm = readPcm(path.resolve("tests/fixtures/dictation/banana.wav"));
    const fresh = await prepareDictationSpeech(pcm);
    expect(prewarmDictationSpeech()).toBe(true);
    // Let the spare spawn, check the model and build its detector.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const warmed = await prepareDictationSpeech(pcm);
    expect(warmed).toEqual({ ...fresh, prestarted: true });
    expect(warmed.available).toBe(true);
  });
  it("falls back when the model is absent or invalid", async () => {
    expect(await prepareDictationSpeech(audio(1), { modelPath: null })).toMatchObject({
      available: false,
    });
    expect(
      await prepareDictationSpeech(audio(1), { modelPath: path.resolve("package.json") })
    ).toMatchObject({ available: false });
  });
  it("cancels a pending process and bounds its runtime", async () => {
    const controller = new AbortController();
    const pending = prepareDictationSpeech(audio(30), { signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ available: false, reason: "cancelled" });
    expect(await prepareDictationSpeech(audio(30), { timeoutMs: 1 })).toMatchObject({
      available: false,
      reason: "timeout",
    });
  });
});
