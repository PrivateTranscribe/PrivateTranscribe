import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  DiarizationManager,
  DEFAULT_EMBEDDING_RELATIVE_PATH,
  DEFAULT_SEGMENTATION_RELATIVE_PATH,
  copyFloat32Samples,
  normalizeDiarizationResult,
  normalizeSpeakerId,
} = require("../../../src/helpers/diarizationManager");

const tempDirs: string[] = [];

function makeTempModelsDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-diarization-test-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.dirname(path.join(dir, DEFAULT_SEGMENTATION_RELATIVE_PATH)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(dir, DEFAULT_SEGMENTATION_RELATIVE_PATH), "segmentation");
  fs.writeFileSync(path.join(dir, DEFAULT_EMBEDDING_RELATIVE_PATH), "embedding");
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("DiarizationManager", () => {
  it("normalizes speaker ids", () => {
    expect(normalizeSpeakerId(0)).toBe("SPEAKER_00");
    expect(normalizeSpeakerId("2")).toBe("SPEAKER_02");
    expect(normalizeSpeakerId("speaker-10")).toBe("SPEAKER_10");
  });

  it("normalizes diarization results", () => {
    const result = normalizeDiarizationResult([
      { speaker: 0, start: 0.1234, end: 1.5678 },
      { speaker: 1, start: 2, end: 3 },
    ]);

    expect(result.success).toBe(true);
    expect(result.speakerCount).toBe(2);
    expect(result.speakers).toEqual(["SPEAKER_00", "SPEAKER_01"]);
    expect(result.segments[0]).toMatchObject({ start: 0.123, end: 1.568 });
  });

  it("copies sherpa wave samples into a JS-owned Float32Array", () => {
    const samples = new Float32Array([0.1, -0.2, 0.3]);
    const copy = copyFloat32Samples(samples);

    expect(copy).toBeInstanceOf(Float32Array);
    expect(copy).not.toBe(samples);
    expect(Array.from(copy)).toEqual(Array.from(samples));

    samples[0] = 0.9;
    expect(copy[0]).toBeCloseTo(0.1);
  });

  it("reports missing model files", () => {
    const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-diarization-missing-"));
    tempDirs.push(modelsDir);
    const manager = new DiarizationManager({ modelsDir, loadSherpa: () => ({}) });

    expect(manager.getModelStatus().ready).toBe(false);
    expect(() => manager.buildConfig()).toThrow(/not downloaded/);
  });

  it("builds sherpa config for auto speaker count", () => {
    const manager = new DiarizationManager({
      modelsDir: makeTempModelsDir(),
      loadSherpa: () => ({}),
    });
    const config = manager.buildConfig({ threshold: 0.8 });

    expect(config.clustering.numClusters).toBe(-1);
    expect(config.clustering.threshold).toBe(0.8);
    expect(config.segmentation.pyannote.model).toContain("model.int8.onnx");
  });

  it("builds sherpa config for expected speaker count", () => {
    const manager = new DiarizationManager({
      modelsDir: makeTempModelsDir(),
      loadSherpa: () => ({}),
    });
    const config = manager.buildConfig({ expectedSpeakers: 3 });

    expect(config.clustering.numClusters).toBe(3);
  });

  it("reclusters excess speakers by voice using the same native instance", async () => {
    let instances = 0;
    const setConfig = vi.fn();
    const manager = new DiarizationManager({
      modelsDir: makeTempModelsDir(),
      loadSherpa: () => ({
        OfflineSpeakerDiarization: class {
          sampleRate = 16000;
          count = 7;
          constructor() {
            instances += 1;
          }
          setConfig(config: any) {
            setConfig(config);
            this.count = config.clustering.numClusters;
          }

          process() {
            return Array.from({ length: this.count }, (_, index) => ({
              label: index,
              start: index,
              end: index + 1,
            }));
          }
        },
        readWave: () => ({ sampleRate: 16000, samples: new Float32Array(16000 * 7) }),
      }),
    });

    const result = await manager.diarizeWavFile("unused.wav", { maxSpeakers: 6 });

    expect(result.success).toBe(true);
    expect(result.speakerCount).toBeLessThanOrEqual(6);
    expect(instances).toBe(1);
    expect(setConfig).toHaveBeenCalledWith({ clustering: { numClusters: 6, threshold: 0.9 } });
  });

  // `heard` is how many voices are long enough to come back when n are asked for.
  function managerHearing(heard: (asked: number) => number) {
    const asked: number[] = [];
    const manager = new DiarizationManager({
      modelsDir: makeTempModelsDir(),
      loadSherpa: () => ({
        OfflineSpeakerDiarization: class {
          sampleRate = 16000;
          clusters: number;
          constructor(config: any) {
            this.clusters = config.clustering.numClusters;
          }
          setConfig(config: any) {
            this.clusters = config.clustering.numClusters;
          }
          process() {
            asked.push(this.clusters);
            return Array.from({ length: heard(this.clusters) }, (_, index) => ({
              speaker: index * 2,
              start: index * 10,
              end: index * 10 + 9,
            }));
          }
        },
        readWave: () => ({ sampleRate: 16000, samples: new Float32Array(16000) }),
      }),
    });
    return { manager, asked };
  }

  it("asks for one more voice when a noise took the place of a person", async () => {
    const { manager, asked } = managerHearing((count) => count - 1);
    const result = await manager.diarizeWavFile("unused.wav", { expectedSpeakers: 3 });
    expect(asked).toEqual([3, 4]);
    expect(result.speakers).toEqual(["SPEAKER_00", "SPEAKER_01", "SPEAKER_02"]);
  });

  it("stops asking for voices that are not there", async () => {
    const { manager, asked } = managerHearing(() => 2);
    const result = await manager.diarizeWavFile("unused.wav", { expectedSpeakers: 3 });
    expect(asked).toEqual([3, 4, 5]);
    expect(result.speakerCount).toBe(2);
  });

  it("hears a recording once when every asked voice is there", async () => {
    const { manager, asked } = managerHearing((count) => count);
    await manager.diarizeWavFile("unused.wav", { expectedSpeakers: 3 });
    expect(asked).toEqual([3]);
  });

  function fakeSherpaWithVoices(segments: any[], voiceOf: (start: number) => number[]) {
    const extractorCalls: number[] = [];
    return {
      extractorCalls,
      sherpa: {
        OfflineSpeakerDiarization: class {
          sampleRate = 16000;
          setConfig() {}
          process() {
            return segments.map((segment) => ({ ...segment }));
          }
        },
        SpeakerEmbeddingExtractor: class {
          createStream() {
            return {
              offset: 0,
              acceptWaveform(this: any, wave: any) {
                this.offset = Math.round(wave.samples[0]);
              },
            };
          }
          compute(stream: any) {
            extractorCalls.push(stream.offset);
            return Float32Array.from(voiceOf(stream.offset));
          }
        },
        readWave: () => {
          // Each sample holds its own position in seconds, so the fake extractor
          // can tell which window it was given without real audio.
          const samples = Float32Array.from({ length: 16000 * 60 }, (_, i) => i / 16000);
          return { sampleRate: 16000, samples };
        },
      },
    };
  }

  it("attaches tiny clusters to the most similar voice under automatic counting", async () => {
    const segments = [
      { label: 0, start: 0, end: 20 },
      { label: 1, start: 21, end: 40 },
      { label: 2, start: 41, end: 41.5 }, // laughter-sized fragment of voice 1
      { label: 3, start: 43, end: 45 }, // short fragment of voice 0
    ];
    const voiceOf = (start: number) => (start >= 21 && start < 43 ? [0, 1] : [1, 0]);
    const { sherpa, extractorCalls } = fakeSherpaWithVoices(segments, voiceOf);
    const manager = new DiarizationManager({
      modelsDir: makeTempModelsDir(),
      loadSherpa: () => sherpa,
    });

    const result = await manager.diarizeWavFile("unused.wav", {});

    expect(result.speakerCount).toBe(2);
    expect(result.segments.map((s: any) => s.speaker)).toEqual([
      "SPEAKER_00",
      "SPEAKER_01",
      "SPEAKER_01",
      "SPEAKER_00",
    ]);
    expect(result.smallClusterMerges).toEqual([
      { from: "2", to: "1", similarity: 1 },
      { from: "3", to: "0", similarity: 1 },
    ]);
    expect(result.config).toMatchObject({ minClusterSeconds: 4, minClusterShare: 0.05 });
    // Long segments are embedded from a bounded window, never whole.
    expect(extractorCalls.length).toBe(4);
  });

  it("keeps every cluster when a supplied count or a zero floor disables merging", async () => {
    const segments = [
      { label: 0, start: 0, end: 20 },
      { label: 1, start: 21, end: 21.5 },
    ];
    const { sherpa, extractorCalls } = fakeSherpaWithVoices(segments, () => [1, 0]);
    const manager = new DiarizationManager({
      modelsDir: makeTempModelsDir(),
      loadSherpa: () => sherpa,
    });

    const exact = await manager.diarizeWavFile("unused.wav", { expectedSpeakers: 2 });
    expect(exact.speakerCount).toBe(2);
    const off = await manager.diarizeWavFile("unused.wav", {
      minClusterSeconds: 0,
      minClusterShare: 0,
    });
    expect(off.speakerCount).toBe(2);
    expect(off.smallClusterMerges).toEqual([]);
    expect(extractorCalls).toEqual([]);
  });

  it("returns the unmerged clusters when the embedding model fails", async () => {
    const segments = [
      { label: 0, start: 0, end: 20 },
      { label: 1, start: 21, end: 21.5 },
    ];
    const { sherpa } = fakeSherpaWithVoices(segments, () => [1, 0]);
    sherpa.SpeakerEmbeddingExtractor = class {
      constructor() {
        throw new Error("model missing");
      }
    } as any;
    const manager = new DiarizationManager({
      modelsDir: makeTempModelsDir(),
      loadSherpa: () => sherpa,
    });

    const result = await manager.diarizeWavFile("unused.wav", {});
    expect(result.success).toBe(true);
    expect(result.speakerCount).toBe(2);
    expect(result.smallClusterMerges).toEqual([]);
  });

  it.each([0, -1, 1.01, 2])(
    "rejects native-crashing threshold %s before loading sherpa",
    (threshold) => {
      const loadSherpa = vi.fn();
      const manager = new DiarizationManager({ modelsDir: makeTempModelsDir(), loadSherpa });
      expect(() => manager.buildConfig({ threshold })).toThrow(/threshold/);
      expect(loadSherpa).not.toHaveBeenCalled();
    }
  );

  it("cancels an active worker, waits for its exit, and removes its payload", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    let payloadPath = "";
    const spawn = vi.fn((_exe, args) => {
      payloadPath = args[1];
      return child;
    });
    const manager = new DiarizationManager({ modelsDir: makeTempModelsDir(), spawn });
    const controller = new AbortController();
    const pending = manager.diarizeWavFileInWorker("test.wav", { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({
      cancelled: true,
      code: "TRANSCRIPTION_CANCELLED",
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    expect(JSON.parse(fs.readFileSync(payloadPath, "utf8")).options).not.toHaveProperty("signal");
    controller.abort();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(fs.existsSync(payloadPath)).toBe(true);
    child.emit("close", null);
    await rejected;
    expect(fs.existsSync(payloadPath)).toBe(false);
  });

  it("does not spawn work for a cancelled request", async () => {
    const spawn = vi.fn();
    const manager = new DiarizationManager({ spawn });
    const controller = new AbortController();
    controller.abort();
    await expect(
      manager.diarizeWavBufferInWorker(Buffer.from("wav"), { signal: controller.signal })
    ).rejects.toMatchObject({ cancelled: true });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("cleans up the abort listener after successful worker completion", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    const spawn = vi.fn(() => child);
    const manager = new DiarizationManager({ spawn });
    const controller = new AbortController();
    const pending = manager.diarizeWavFileInWorker("test.wav", { signal: controller.signal });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    child.stdout.write(JSON.stringify({ success: true, result: { segments: [] } }));
    child.emit("close", 0);
    await expect(pending).resolves.toEqual({ segments: [] });
    controller.abort();
    expect(child.kill).not.toHaveBeenCalled();
  });

  // The Transcribe page shows these messages when speaker labels fail.
  describe("a worker that stops without a result", () => {
    async function runWorker(output: { stdout?: string; stderr?: string; code: number | null }) {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(),
      });
      const spawn = vi.fn(() => child);
      const logger = { info: vi.fn(), warn: vi.fn() };
      const manager = new DiarizationManager({ modelsDir: makeTempModelsDir(), spawn, logger });
      const pending = manager.diarizeWavFileInWorker("test.wav", {});
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
      if (output.stdout) child.stdout.write(output.stdout);
      if (output.stderr) child.stderr.write(output.stderr);
      child.emit("close", output.code, null);
      const error = await pending.then(
        () => null,
        (rejection) => rejection
      );
      return { error, logger };
    }

    it("names the error line of a worker that died while loading", async () => {
      const stderr = [
        "node:internal/modules/cjs/loader:1228",
        "  throw err;",
        "  ^",
        "",
        "Error: Cannot find module 'electron'",
        "Require stack:",
        "- C:\\Program Files\\PrivateTranscribe\\resources\\app.asar\\src\\helpers\\debugLogger.js",
      ].join("\n");

      const { error, logger } = await runWorker({ stderr, code: 1 });

      expect(error.message).toBe(
        "The speaker engine exited with code 1 before it returned a result: Error: Cannot find module 'electron'"
      );
      // The whole output still reaches the debug log.
      expect(logger.warn).toHaveBeenCalledWith(
        "Diarization worker stopped without a result",
        expect.objectContaining({ code: 1, stderr: expect.stringContaining("Require stack") })
      );
    });

    it("reports a native crash by its Windows exception code", async () => {
      const { error } = await runWorker({ code: 0xc0000005 });

      expect(error.message).toBe("The speaker engine crashed (exit code 0xC0000005).");
    });

    it("passes on the error the worker reported itself", async () => {
      const stdout = JSON.stringify({
        success: false,
        error: "Diarization expects 16000 Hz audio, got 8000 Hz.",
      });

      const { error } = await runWorker({ stdout, code: 1 });

      expect(error.message).toBe("Diarization expects 16000 Hz audio, got 8000 Hz.");
    });
  });
});
