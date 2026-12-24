import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import WhisperManagerModule from "../../../src/helpers/whisper.js";

const WhisperManager = (WhisperManagerModule as any).default ?? WhisperManagerModule;

/**
 * What the model picker shows comes from these checks: a model counts as
 * downloaded only when its file is there and big enough, and the cache
 * clean-up removes model files and nothing else. Every test points the
 * manager at its own temporary folder, so the developer's real model cache is
 * never read or touched.
 */

const TINY_FILE = "ggml-tiny.bin";
const TINY_MIN_BYTES = Math.floor(75 * 1_000_000 * 0.9);

let modelsDir: string;
let manager: any;

beforeEach(() => {
  modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-whisper-models-"));
  manager = new WhisperManager();
  manager.getModelsDir = () => modelsDir;
});

afterEach(() => {
  fs.rmSync(modelsDir, { recursive: true, force: true });
});

/** A placeholder of `bytes` bytes; truncate extends it without writing data. */
function placeModel(fileName: string, bytes: number) {
  const filePath = path.join(modelsDir, fileName);
  fs.writeFileSync(filePath, "");
  fs.truncateSync(filePath, bytes);
  return filePath;
}

describe("Whisper model paths", () => {
  it("refuses a name outside the model registry", () => {
    expect(() => manager.getModelPath("../../evil")).toThrow(/Invalid model name/);
    expect(manager.isModelDownloaded("../../evil")).toBe(false);
  });

  it("resolves a registry model inside the models folder", () => {
    expect(manager.getModelPath("tiny")).toBe(path.resolve(modelsDir, TINY_FILE));
  });
});

describe("Whisper model status", () => {
  it("reports a missing model as not downloaded", async () => {
    await expect(manager.checkModelStatus("tiny")).resolves.toEqual({
      model: "tiny",
      downloaded: false,
      success: true,
    });
    expect(manager.getModelFileStatus("tiny")).toMatchObject({ exists: false, valid: false });
  });

  it("reports a cut-off download as incomplete, with a reason", async () => {
    placeModel(TINY_FILE, 1024);

    const status = await manager.checkModelStatus("tiny");
    expect(status).toMatchObject({ downloaded: false, valid: false, size_bytes: 1024 });
    expect(status.error).toMatch(/incomplete or corrupt/);
    expect(manager.isModelDownloaded("tiny")).toBe(false);
  });

  it("reports a full-size model as downloaded", async () => {
    placeModel(TINY_FILE, TINY_MIN_BYTES);

    const status = await manager.checkModelStatus("tiny");
    expect(status).toMatchObject({
      downloaded: true,
      valid: true,
      size_mb: Math.round(TINY_MIN_BYTES / (1024 * 1024)),
      error: undefined,
    });
    expect(manager.getModelFileStatus("tiny")).toMatchObject({
      exists: true,
      valid: true,
      minSize: TINY_MIN_BYTES,
    });
    expect(manager.isModelDownloaded("tiny")).toBe(true);
  });

  it("lists every registry model with its status", async () => {
    placeModel(TINY_FILE, TINY_MIN_BYTES);

    const result = await manager.listWhisperModels();
    expect(result.success).toBe(true);
    expect(result.cache_dir).toBe(modelsDir);
    expect(result.models.map((m: any) => m.model)).toContain("base");
    const downloaded = result.models.filter((m: any) => m.downloaded).map((m: any) => m.model);
    expect(downloaded).toEqual(["tiny"]);
  });
});

describe("Whisper model removal", () => {
  it("deletes one model and reports what it freed", async () => {
    placeModel(TINY_FILE, 2 * 1024 * 1024);

    await expect(manager.deleteWhisperModel("tiny")).resolves.toEqual({
      model: "tiny",
      deleted: true,
      freed_bytes: 2 * 1024 * 1024,
      freed_mb: 2,
      success: true,
    });
    expect(fs.existsSync(path.join(modelsDir, TINY_FILE))).toBe(false);

    await expect(manager.deleteWhisperModel("tiny")).resolves.toMatchObject({
      deleted: false,
      success: false,
      error: "Model not found",
    });
  });

  it("clears every model file and leaves other files alone", async () => {
    placeModel(TINY_FILE, 1024 * 1024);
    placeModel("ggml-base.bin", 1024 * 1024);
    fs.writeFileSync(path.join(modelsDir, "notes.txt"), "keep me");

    await expect(manager.deleteAllWhisperModels()).resolves.toEqual({
      success: true,
      deleted_count: 2,
      freed_bytes: 2 * 1024 * 1024,
      freed_mb: 2,
    });
    expect(fs.readdirSync(modelsDir)).toEqual(["notes.txt"]);
  });

  it("says which model it could not delete, and still deletes the others", async () => {
    placeModel(TINY_FILE, 1024 * 1024);
    placeModel("ggml-base.bin", 1024 * 1024);
    const unlink = fs.promises.unlink;
    vi.spyOn(fs.promises, "unlink").mockImplementation(async (file) => {
      if (String(file).endsWith("ggml-base.bin")) throw new Error("EBUSY: file in use");
      return unlink(file);
    });

    const result = await manager.deleteAllWhisperModels();
    vi.restoreAllMocks();

    expect(result).toEqual({
      success: false,
      error: "Could not delete ggml-base.bin (EBUSY: file in use)",
      deleted_count: 1,
      freed_bytes: 1024 * 1024,
      freed_mb: 1,
    });
    expect(fs.readdirSync(modelsDir)).toEqual(["ggml-base.bin"]);
  });

  it("treats a missing models folder as nothing to clear", async () => {
    fs.rmSync(modelsDir, { recursive: true, force: true });

    await expect(manager.deleteAllWhisperModels()).resolves.toEqual({
      success: true,
      deleted_count: 0,
      freed_bytes: 0,
      freed_mb: 0,
    });
  });

  it("reports a folder it cannot read instead of throwing", async () => {
    // A file where the folder should be makes readdir fail.
    const notADir = path.join(modelsDir, "file-not-dir");
    fs.writeFileSync(notADir, "");
    manager.getModelsDir = () => notADir;

    const result = await manager.deleteAllWhisperModels();
    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it("has nothing to cancel when no download runs", async () => {
    await expect(manager.cancelDownload()).resolves.toEqual({
      success: false,
      error: "No active download to cancel",
    });

    const abort = vi.fn();
    manager.currentDownloadProcess = { abort };
    manager.activeDownloadModel = "tiny";
    await expect(manager.cancelDownload()).resolves.toMatchObject({ success: true });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(manager.activeDownloadModel).toBeNull();
  });
});

describe("Whisper audio input", () => {
  it("accepts a Buffer, a typed-array view, an ArrayBuffer and a file path", async () => {
    const buffer = Buffer.from([1, 2, 3, 4]);
    await expect(manager.audioBlobToBuffer(buffer)).resolves.toBe(buffer);

    const backing = new Uint8Array([9, 1, 2, 3, 9]);
    const view = new Uint8Array(backing.buffer, 1, 3);
    expect([...(await manager.audioBlobToBuffer(view))]).toEqual([1, 2, 3]);

    expect([...(await manager.audioBlobToBuffer(new Uint8Array([5, 6]).buffer))]).toEqual([5, 6]);

    const filePath = path.join(modelsDir, "clip.wav");
    fs.writeFileSync(filePath, Buffer.from([7, 8]));
    expect([...(await manager.audioBlobToBuffer(filePath))]).toEqual([7, 8]);

    await expect(manager.audioBlobToBuffer(42)).rejects.toThrow(/Unsupported audio data type/);
  });
});

describe("Whisper result parsing", () => {
  it("reads whisper-server JSON given as a string", () => {
    expect(
      manager.parseWhisperResult(JSON.stringify({ text: " Hello\nworld ", language: "english" }))
    ).toEqual({ success: true, text: "Hello world", detectedLanguage: "english" });
  });

  it("falls back to plain text when the output is not JSON", () => {
    expect(manager.parseWhisperResult("plain words")).toEqual({
      success: true,
      text: "plain words",
    });
    expect(manager.parseWhisperResult("[BLANK_AUDIO]")).toEqual({
      success: false,
      message: "No audio detected",
    });
    expect(() => manager.parseWhisperResult("   ")).toThrow(/Failed to parse Whisper output/);
  });

  it("joins whisper.cpp CLI segments", () => {
    expect(
      manager.parseWhisperResult({
        transcription: [{ text: " One" }, { text: " two." }],
        detected_language: "da",
        detected_language_probability: 0.91,
      })
    ).toEqual({
      success: true,
      text: "One two.",
      detectedLanguage: "da",
      detectedLanguageProbability: 0.91,
    });
    expect(manager.parseWhisperResult({ transcription: [{ text: "[ BLANK_AUDIO ]" }] })).toEqual({
      success: false,
      message: "No audio detected",
    });
  });

  it("treats a missing or non-text answer as no audio", () => {
    expect(manager.parseWhisperResult({ text: 42 })).toEqual({
      success: false,
      message: "No audio detected",
    });
    expect(manager.parseWhisperResult({ segments: [] })).toEqual({
      success: false,
      message: "No audio detected",
    });
    expect(() => manager.parseWhisperResult(null)).toThrow(/Unexpected Whisper output type/);
  });
});
