/**
 * Both local engines are started by the renderer when a recording starts.
 * That is when the dictation's speech detector starts too, and stopping the
 * engine (quit, update, model switch) kills a detector nobody used.
 */

import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir(), isReady: () => false },
}));

const runner = require("../../../src/helpers/dictationSpeechRunner");
const ParakeetManager = require("../../../src/helpers/parakeet");
const WhisperManager = require("../../../src/helpers/whisper");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("speech detector start with the engine", () => {
  it("starts with Parakeet and is killed when Parakeet stops", async () => {
    const prewarm = vi.spyOn(runner, "prewarmDictationSpeech").mockReturnValue(true);
    const dispose = vi.spyOn(runner, "disposeSpareDictationSpeech").mockImplementation(() => {});
    const manager = new ParakeetManager();
    vi.spyOn(manager.engine, "start").mockResolvedValue({ success: true });
    vi.spyOn(manager.engine, "stop").mockResolvedValue(undefined);

    await manager.startServer("parakeet-tdt-0.6b-v3");
    expect(prewarm).toHaveBeenCalledTimes(1);

    await manager.stopServer();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("starts with Whisper and is killed when Whisper stops", async () => {
    const prewarm = vi.spyOn(runner, "prewarmDictationSpeech").mockReturnValue(true);
    const dispose = vi.spyOn(runner, "disposeSpareDictationSpeech").mockImplementation(() => {});
    const manager = new WhisperManager();
    vi.spyOn(manager.serverManager, "isAvailable").mockReturnValue(false);
    vi.spyOn(manager.serverManager, "stop").mockResolvedValue(undefined);

    await manager.startServer("base");
    expect(prewarm).toHaveBeenCalledTimes(1);

    await manager.stopServer();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("still starts Parakeet when the detector cannot start", async () => {
    vi.spyOn(runner, "prewarmDictationSpeech").mockImplementation(() => {
      throw new Error("no fork");
    });
    const manager = new ParakeetManager();
    const start = vi.spyOn(manager.engine, "start").mockResolvedValue({ success: true });

    await expect(manager.startServer("parakeet-tdt-0.6b-v3")).resolves.toEqual({ success: true });
    expect(start).toHaveBeenCalledTimes(1);
  });
});
