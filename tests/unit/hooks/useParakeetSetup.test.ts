import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSpeedTestFlow } from "../../../src/hooks/useParakeetSetup";

const SLOW = { success: true, decodeMs: 2400, audioSec: 10, passed: false };
const FAST = { success: true, decodeMs: 220, audioSec: 10, passed: true };
// What the main process answers when a quit stops the engine under the test.
const STOPPED = {
  success: false,
  error: "parakeet-stopped",
  message: "Parakeet engine was stopped",
};

describe("the Parakeet speed test and the model on disk (#245)", () => {
  const deleteParakeetModel = vi.fn(async () => ({ success: true }));
  const applyEngine = vi.fn();

  function answer(parakeetSpeedTest: () => Promise<unknown>) {
    vi.stubGlobal("window", {
      electronAPI: {
        parakeetSpeedTest,
        deleteParakeetModel,
        checkParakeetModelStatus: async () => ({ downloaded: true }),
        listWhisperModels: async () => ({ success: true, models: [] }),
      },
    });
  }

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("keeps a new download when the test was stopped, as a quit does", async () => {
    answer(async () => STOPPED);
    await runSpeedTestFlow(applyEngine, { justDownloaded: true });
    expect(deleteParakeetModel).not.toHaveBeenCalled();
    expect(applyEngine).toHaveBeenCalledWith(
      expect.objectContaining({ localTranscriptionProvider: "whisper" })
    );
  });

  it("keeps a new download when the test threw", async () => {
    answer(async () => {
      throw new Error("no engine");
    });
    await runSpeedTestFlow(applyEngine, { justDownloaded: true });
    expect(deleteParakeetModel).not.toHaveBeenCalled();
  });

  it("keeps a model that was there before, even when this PC is too slow for it", async () => {
    answer(async () => SLOW);
    await runSpeedTestFlow(applyEngine, { justDownloaded: false });
    expect(deleteParakeetModel).not.toHaveBeenCalled();
    expect(applyEngine).toHaveBeenCalledWith(
      expect.objectContaining({ localTranscriptionProvider: "whisper" })
    );
  });

  it("deletes a new download that a finished test found too slow", async () => {
    answer(async () => SLOW);
    await runSpeedTestFlow(applyEngine, { justDownloaded: true });
    expect(deleteParakeetModel).toHaveBeenCalledOnce();
  });

  it("keeps Parakeet after a fast test", async () => {
    answer(async () => FAST);
    await runSpeedTestFlow(applyEngine, { justDownloaded: true });
    expect(deleteParakeetModel).not.toHaveBeenCalled();
    expect(applyEngine).not.toHaveBeenCalled();
  });
});
