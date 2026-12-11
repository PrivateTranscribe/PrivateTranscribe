import { beforeEach, describe, expect, it, vi } from "vitest";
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

import AudioManager from "../../../src/helpers/audioManager";
import WhisperServerManager from "../../../src/helpers/whisperServer";

/**
 * Auto with one spoken language still detects. The one language only wins when
 * Whisper gives it at least a tenth of its winner's share, so a clearly English
 * sentence from a Danish speaker on Auto stays English. Sending "da" instead
 * would decode it as Danish (review of #172).
 */
describe("Auto with one spoken language", () => {
  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    Object.defineProperty(globalThis, "navigator", {
      value: { mediaDevices: null },
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
  });

  it("sends the language as allowed, not as set", async () => {
    localStorageMock.setItem("useLocalWhisper", "true");
    localStorageMock.setItem("localTranscriptionProvider", "whisper");
    localStorageMock.setItem("whisperModel", "large-v3");
    localStorageMock.setItem("preferredLanguage", "auto");
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["da"]));
    const transcribe = vi.fn().mockResolvedValue({ success: true, text: "Hello there." });
    (globalThis.window as any).electronAPI = { transcribeLocalWhisper: transcribe };

    const manager: any = new AudioManager();
    manager.setCallbacks({
      onStateChange: vi.fn(),
      onError: vi.fn(),
      onTranscriptionComplete: vi.fn(),
    });
    manager.isProcessing = true;
    await manager.processAudio(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }), {
      durationSeconds: 3,
    });

    expect(transcribe).toHaveBeenCalledTimes(1);
    const options = transcribe.mock.calls[0][1];
    expect(options.language).toBeUndefined();
    expect(options.allowedLanguages).toEqual(["da"]);
  });

  it("keeps a confident English result for a Danish speaker", async () => {
    const manager: any = new WhisperServerManager();
    manager.ready = true;
    manager.process = {};
    manager.canConvert = true;
    manager._scheduleIdleCheck = vi.fn();
    manager._convertToWav = vi.fn().mockResolvedValue(Buffer.from("wav"));
    manager._splitWavIntoTranscriptionChunks = vi
      .fn()
      .mockReturnValue([{ buffer: Buffer.from("chunk-0"), durationSeconds: 5, offsetSeconds: 0 }]);
    manager._postInference = vi.fn().mockResolvedValue({
      text: "I put the banana in my backpack yesterday.",
      language: "english",
      language_probabilities: { en: 0.96, da: 0.004 },
    });

    const result = await manager.transcribe(Buffer.from("audio"), { allowedLanguages: ["da"] });

    // One pass, asked with the distribution, and no re-decode in Danish.
    expect(manager._postInference).toHaveBeenCalledTimes(1);
    expect(manager._postInference.mock.calls[0][1]).toMatchObject({
      language: null,
      languageProbabilities: true,
    });
    expect(result.text).toBe("I put the banana in my backpack yesterday.");
  });
});
