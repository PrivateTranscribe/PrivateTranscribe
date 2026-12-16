import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { localStorageMock } from "../../setup";

vi.mock("../../../src/services/ReasoningService", () => ({
  default: {
    processText: vi.fn(),
    isAvailable: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock("../../../src/helpers/contextPipeline", () => ({
  getContext: vi.fn(),
  isSmartContextEnabled: vi.fn(() => false),
  isFileIdentifiersEnabled: vi.fn(() => false),
  isLlmContextEnhancementEnabled: vi.fn(() => false),
  buildWhisperContextHint: vi.fn(),
  buildFileIdentifierHint: vi.fn(),
}));

vi.mock("../../../src/utils/languageCompat", () => ({
  resolveTranscriptionLanguage: vi.fn(() => null),
}));

import AudioManager from "../../../src/helpers/audioManager";

type Engine = "whisper" | "parakeet" | "cloud";

/**
 * Breath or room noise comes back from the engine as a stock phrase. The noise
 * filter must judge the engine's own words, before AI cleanup gets them: a
 * dropped dictation makes no cleanup request at all.
 */
describe("AudioManager non-speech filter before AI cleanup", () => {
  let engineText: string;

  const useEngine = (engine: Engine) => {
    localStorageMock.setItem("useLocalWhisper", engine === "cloud" ? "false" : "true");
    localStorageMock.setItem(
      "localTranscriptionProvider",
      engine === "parakeet" ? "nvidia" : "whisper"
    );
  };

  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    Object.defineProperty(globalThis, "navigator", {
      value: { mediaDevices: null },
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
    localStorageMock.setItem("reasoningModel", "gpt-5-mini");
    engineText = "";
    (globalThis.window as any).electronAPI = {
      transcribeLocalWhisper: vi.fn(async () => ({ success: true, text: engineText })),
      transcribeLocalParakeet: vi.fn(async () => ({ success: true, text: engineText })),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ text: engineText }), { status: 200 }) as any)
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function makeManager() {
    const manager: any = new AudioManager();
    const delivered: string[] = [];
    manager.setCallbacks({
      onStateChange: vi.fn(),
      onError: vi.fn(),
      onTranscriptionComplete: vi.fn(async (result: { text: string }) => {
        delivered.push(result.text);
      }),
    });
    vi.spyOn(manager, "isReasoningAvailable").mockResolvedValue(true);
    vi.spyOn(manager, "getAPIKey").mockResolvedValue("test-key");
    vi.spyOn(manager, "getTranscriptionModel").mockReturnValue("whisper-1");
    const cleanup = vi
      .spyOn(manager, "processWithReasoningModel")
      .mockImplementation(async (text: string) => `Cleaned: ${text}`);
    // The recorder's stop handler marks the dictation as processing first.
    manager.isProcessing = true;
    return { manager, cleanup, delivered };
  }

  const blob = () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/webm" });

  for (const [engine, method] of [
    ["whisper", "transcribeLocalWhisper"],
    ["parakeet", "transcribeLocalParakeet"],
  ] as const) {
    it(`keeps a spoken thank-you after a pause on ${engine}, even without rewriting`, async () => {
      useEngine(engine);
      (window as any).electronAPI[method].mockResolvedValue({
        success: true,
        text: "Thank you.",
        detectedSpeechSeconds: 0.55,
      });
      const { manager, cleanup, delivered } = makeManager();
      cleanup.mockResolvedValue("Thank you.");
      await manager.processAudio(blob(), { durationSeconds: 5.38 });
      expect(cleanup).toHaveBeenCalledOnce();
      expect(delivered).toEqual(["Thank you."]);
    });

    it(`drops a short breath before cleanup on ${engine}`, async () => {
      useEngine(engine);
      (window as any).electronAPI[method].mockResolvedValue({
        success: true,
        text: "Thank you.",
        detectedSpeechSeconds: 0,
      });
      const { manager, cleanup, delivered } = makeManager();
      await manager.processAudio(blob(), { durationSeconds: 3.8 });
      expect(cleanup).not.toHaveBeenCalled();
      expect(delivered).toEqual([]);
    });
  }

  it.each(["whisper", "parakeet", "cloud"] as const)(
    "sends no cleanup request for a %s dictation the filter drops",
    async (engine) => {
      useEngine(engine);
      engineText = "Thank you.";
      const { manager, cleanup, delivered } = makeManager();

      await manager.processAudio(blob(), { durationSeconds: 6 });

      expect(cleanup).not.toHaveBeenCalled();
      expect(delivered).toEqual([]);
    }
  );

  it.each(["whisper", "parakeet", "cloud"] as const)(
    "cleans and delivers a real %s dictation as before",
    async (engine) => {
      useEngine(engine);
      engineText = "Thank you for the report.";
      const { manager, cleanup, delivered } = makeManager();
      await manager.processAudio(blob(), { durationSeconds: 6 });
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(cleanup.mock.calls[0][0]).toBe("Thank you for the report.");
      expect(delivered).toEqual(["Cleaned: Thank you for the report."]);
    }
  );

  it("still cleans a short thank-you, which the stock phrase rule leaves alone", async () => {
    useEngine("whisper");
    engineText = "Thank you.";
    const { manager, cleanup, delivered } = makeManager();

    await manager.processAudio(blob(), { durationSeconds: 1.5 });

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual(["Cleaned: Thank you."]);
  });
});
