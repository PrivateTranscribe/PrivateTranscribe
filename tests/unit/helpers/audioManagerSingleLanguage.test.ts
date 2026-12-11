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

/**
 * A user who speaks one language and is on Auto gets that language on the
 * wire. Whisper's detection inside a set of one can only end there, and it
 * costs a second encoder pass and the richer response.
 */
describe("AudioManager local Whisper language with one spoken language", () => {
  let transcribe: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    Object.defineProperty(globalThis, "navigator", {
      value: { mediaDevices: null },
      writable: true,
      configurable: true,
    });
    localStorageMock.clear();
    localStorageMock.setItem("useLocalWhisper", "true");
    localStorageMock.setItem("localTranscriptionProvider", "whisper");
    localStorageMock.setItem("whisperModel", "large-v3");
    localStorageMock.setItem("preferredLanguage", "auto");
    transcribe = vi.fn().mockResolvedValue({ success: true, text: "Hej med dig." });
    (globalThis.window as any).electronAPI = { transcribeLocalWhisper: transcribe };
  });

  async function dictate() {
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
    return transcribe.mock.calls[0][1];
  }

  it("sends the one language instead of auto", async () => {
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["da"]));

    const options = await dictate();

    expect(options.language).toBe("da");
    expect(options.allowedLanguages).toBeUndefined();
  });

  it("keeps detecting between two spoken languages", async () => {
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["da", "en"]));

    const options = await dictate();

    expect(options.language).toBeUndefined();
    expect(options.allowedLanguages).toEqual(["da", "en"]);
  });

  it("keeps unconstrained auto when no language is named", async () => {
    const options = await dictate();

    expect(options.language).toBeUndefined();
    expect(options.allowedLanguages).toEqual([]);
  });

  it("never turns on translation for the one language sent this way", async () => {
    localStorageMock.setItem("spokenLanguages", JSON.stringify(["da"]));
    localStorageMock.setItem("translateToEnglish", "on");

    const options = await dictate();

    expect(options.language).toBe("da");
    expect(options.translate).toBeUndefined();
  });
});
