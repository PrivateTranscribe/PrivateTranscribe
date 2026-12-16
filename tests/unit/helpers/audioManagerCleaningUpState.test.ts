import { beforeEach, describe, expect, it, vi } from "vitest";
import { localStorageMock } from "../../setup";

vi.mock("../../../src/services/ReasoningService", () => ({
  default: {
    processText: vi.fn(),
    isAvailable: vi.fn().mockResolvedValue(true),
    cancelActiveRequest: vi.fn(),
  },
}));

vi.mock("../../../src/helpers/contextPipeline", () => ({
  getContext: vi.fn(),
  isSmartContextEnabled: vi.fn(() => false),
  isFileIdentifiersEnabled: vi.fn(() => false),
  buildWhisperContextHint: vi.fn(() => ""),
  buildFileIdentifierHint: vi.fn(() => ""),
}));

import AudioManager from "../../../src/helpers/audioManager";
import ReasoningService from "../../../src/services/ReasoningService";

/**
 * AI cleanup can take a minute on a PC without a GPU, and the overlay showed
 * it as transcription (#223). `isCleaningUp` is true only while a cleanup
 * runs, whichever way that cleanup ends.
 */

type Cleanup = { resolve: (text: string) => void; reject: (error: Error) => void };

describe("the cleaning-up state", () => {
  let cleanups: Cleanup[];
  let emitted: Array<{ isProcessing: boolean; isCleaningUp: boolean }>;
  let manager: any;

  const latest = () => emitted[emitted.length - 1];

  /** A dictation whose text has just gone to the cleanup model. */
  const startCleanup = async (generation: number) => {
    manager.isProcessing = true;
    manager.processingGeneration = generation;
    const before = cleanups.length;
    const done = manager.processTranscription("What I said.", "local", {
      processingGeneration: generation,
    });
    await vi.waitFor(() => expect(cleanups).toHaveLength(before + 1));
    return { done, cleanup: cleanups[before] };
  };

  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    localStorageMock.clear();
    localStorageMock.setItem("useReasoningModel", "true");
    localStorageMock.setItem("reasoningProvider", "local");
    localStorageMock.setItem("reasoningModel", "qwen3.8-2b-distill-q4_k_m");

    cleanups = [];
    emitted = [];
    vi.mocked(ReasoningService.isAvailable).mockReset().mockResolvedValue(true);
    vi.mocked(ReasoningService.processText)
      .mockReset()
      .mockImplementation(
        () => new Promise<string>((resolve, reject) => cleanups.push({ resolve, reject }))
      );

    manager = new AudioManager();
    manager._checkBetaFeatureAccess = () => true;
    manager.setCallbacks({ onStateChange: (state: any) => emitted.push(state) });
  });

  it("is on while cleanup runs and off once it has answered", async () => {
    const { done, cleanup } = await startCleanup(1);
    expect(latest()).toMatchObject({ isProcessing: true, isCleaningUp: true });

    cleanup.resolve("What I said, cleaned.");
    await done;

    expect(latest()).toMatchObject({ isProcessing: true, isCleaningUp: false });
  });

  it.each(["no answer", "AI cleanup timed out after 300000 ms"])(
    "goes off when cleanup ends with: %s",
    async (message) => {
      const { done, cleanup } = await startCleanup(1);

      cleanup.reject(new Error(message));

      await expect(done).resolves.toBe("What I said.");
      expect(latest()).toMatchObject({ isProcessing: true, isCleaningUp: false });
    }
  );

  it("goes off at once when the dictation is cancelled", async () => {
    await startCleanup(1);

    manager.cancelProcessing();

    expect(latest()).toMatchObject({ isProcessing: false, isCleaningUp: false });
  });

  it("stays on for a new dictation when a cancelled one's cleanup ends late", async () => {
    const first = await startCleanup(1);
    manager.cancelProcessing();
    const second = await startCleanup(3);
    expect(latest().isCleaningUp).toBe(true);

    first.cleanup.resolve("Too late.");
    await first.done;
    manager.emitStateChange();
    expect(latest().isCleaningUp).toBe(true);

    second.cleanup.resolve("Cleaned.");
    await second.done;
    expect(latest().isCleaningUp).toBe(false);
  });

  it("stays off while there is no cleanup to run", async () => {
    manager.isProcessing = true;
    localStorageMock.setItem("useReasoningModel", "false");

    await manager.processTranscription("What I said.", "local", {});

    manager.emitStateChange();
    expect(emitted.some((state) => state.isCleaningUp)).toBe(false);
  });

  it("is forgotten when the recorder is torn down", async () => {
    await startCleanup(1);

    manager.cleanup();

    const seen = vi.fn();
    manager.setCallbacks({ onStateChange: seen });
    manager.isProcessing = true;
    manager.emitStateChange();
    expect(seen.mock.calls[0][0].isCleaningUp).toBe(false);
  });
});
