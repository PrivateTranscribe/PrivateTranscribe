import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDictationStageClock,
  summarizeDictationStages,
} from "../../../src/utils/dictationStageTimings";

const WhisperServerManager = require("../../../src/helpers/whisperServer");
const runner = require("../../../src/helpers/dictationSpeechRunner");
const { createPcm16WavBuffer } = require("../../../src/helpers/wavPcm");

/** clipboard.js with a stand-in Electron clipboard, as on Windows. */
function loadClipboardManager() {
  const filename = path.resolve("src/helpers/clipboard.js");
  const requireHelper = createRequire(filename);
  const clipboard = { writeText: vi.fn(async () => {}), write: vi.fn(async () => {}) };
  const module = { exports: undefined as any };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module,
    __dirname: path.dirname(filename),
    setTimeout,
    clearTimeout,
    console,
    process: { platform: "win32", env: {} },
    require: (name: string) =>
      name === "electron" ? { clipboard, ClipboardItem: class {}, app: {} } : requireHelper(name),
  });
  return module.exports;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const BANANA = "tests/fixtures/dictation/banana.wav";
const isDuration = (value: unknown) => typeof value === "number" && value >= 0;

describe("dictation stage timings", () => {
  it("times conversion, speech detection, its loudness pass and the trim", async () => {
    vi.spyOn(runner, "prepareDictationSpeech").mockResolvedValue({
      available: true,
      mode: "cleanup",
      regions: 1,
      pcm: Buffer.alloc(16000 * 2, 1),
    });
    const stageTimings: Record<string, unknown> = {};
    await new WhisperServerManager()._convertToWav(fs.readFileSync(BANANA), "speech.wav", {
      speechCleanup: true,
      trimTrailingSilence: true,
      stageTimings,
    });

    expect(stageTimings.speechMode).toBe("cleanup");
    for (const stage of ["conversionMs", "speechDetectionMs", "speechNormalizeMs", "trimMs"]) {
      expect(isDuration(stageTimings[stage]), stage).toBe(true);
    }
  });

  it("times speech detection that leaves the audio unchanged", async () => {
    vi.spyOn(runner, "prepareDictationSpeech").mockResolvedValue({
      available: true,
      mode: "unchanged",
    });
    const stageTimings: Record<string, unknown> = {};
    await new WhisperServerManager()._convertToWav(fs.readFileSync(BANANA), "speech.wav", {
      speechCleanup: true,
      stageTimings,
    });

    expect(isDuration(stageTimings.speechDetectionMs)).toBe(true);
    expect(stageTimings.speechNormalizeMs).toBeUndefined();
  });

  it("times the engine requests of one dictation", async () => {
    const manager = new WhisperServerManager();
    manager.ready = true;
    manager.process = {};
    manager.canConvert = true;
    manager._scheduleIdleCheck = vi.fn();
    manager._convertToWav = vi
      .fn()
      .mockResolvedValue(createPcm16WavBuffer(Buffer.alloc(16000 * 2 * 4, 1)));
    manager._postInference = vi.fn().mockResolvedValue({ text: "words" });
    const stageTimings: Record<string, unknown> = {};

    await manager.transcribe(Buffer.from("webm"), { language: "en", stageTimings });

    expect(manager._convertToWav.mock.calls[0][2].stageTimings).toBe(stageTimings);
    expect(isDuration(stageTimings.engineRequestMs)).toBe(true);
    expect(stageTimings.engineChunks).toBe(1);
  });

  it("times the paste up to the moment Ctrl+V is sent", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    const manager = new (loadClipboardManager())();
    manager._snapshotClipboard = vi.fn(async () => ({ text: "", formats: {} }));
    manager._restoreClipboardAfter = vi.fn(async () => {});
    manager.getFastPastePath = () => "C:\\helper.exe";
    vi.spyOn(manager.pasteDiagnostics, "record").mockResolvedValue(undefined);
    vi.spyOn(manager, "_spawnFastPaste").mockReturnValue(child);

    const pending = manager.pasteText("text");
    await vi.advanceTimersByTimeAsync(30);
    child.stderr.emit("data", Buffer.from("PT_PASTE_STAGE dispatched\n"));
    child.stdout.emit("data", Buffer.from('{"pasted":true,"isTerminal":false}'));
    child.emit("close", 0);
    const result = await pending;

    for (const stage of ["snapshotMs", "clipboardWriteMs", "helperToCtrlVMs", "ctrlVAtMs"]) {
      expect(isDuration(result.timings[stage]), stage).toBe(true);
    }
    expect(result.timings.ctrlVAtMs).toBeLessThanOrEqual(result.timings.totalMs);
  });

  it("sums the stages from key release to paste, with durations only", () => {
    let now = 0;
    const clock = createDictationStageClock(() => now);
    const at = (ms: number, mark: string) => {
      now = ms;
      clock.mark(mark);
    };
    at(0, "stopRequested");
    at(20, "recorderStopped");
    at(270, "finalDataReady");
    at(300, "engineCallStarted");
    clock.note("engineStages", {
      conversionMs: 60,
      speechDetectionMs: 150,
      trimMs: 45,
      engineRequestMs: 320,
      engineChunks: 1,
      speechMode: "trim",
    });
    at(900, "engineCallReturned");
    at(930, "textReady");
    at(940, "historySaveStarted");
    at(955, "historySaved");
    at(956, "pasteStarted");
    clock.note("pasteStages", { ctrlVAtMs: 140, helperToCtrlVMs: 100 });
    at(1200, "pasteReturned");
    clock.note("outputTextLength", 42);

    const summary = summarizeDictationStages(clock);

    expect(summary).toMatchObject({
      recorderStopMs: 20,
      finalDataWaitMs: 250,
      assemblyMs: 30,
      engineCallMs: 600,
      engineIpcAndOtherMs: 25,
      textCleanupMs: 30,
      beforeDeliveryMs: 10,
      historySaveMs: 15,
      pasteCallMs: 244,
      helperToCtrlVMs: 100,
      toCtrlVMs: 1096,
      totalMs: 1200,
      outputTextLength: 42,
      speechMode: "trim",
    });
    expect(
      Object.values(summary).every((value) => typeof value !== "string" || value.length < 40)
    ).toBe(true);
  });
});
