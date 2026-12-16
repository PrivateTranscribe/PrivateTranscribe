import { beforeEach, describe, expect, it, vi } from "vitest";
import { localStorageMock } from "../../setup";

vi.mock("../../../src/services/ReasoningService", () => ({
  default: {
    processText: vi.fn(),
    isAvailable: vi.fn(),
  },
}));

import AudioManager from "../../../src/helpers/audioManager";
import ReasoningService from "../../../src/services/ReasoningService";

const LlamaServerManager = require("../../../src/helpers/llamaServer");

/**
 * The local cleanup model is unloaded after ten quiet minutes, and the next
 * dictation waited for it to load after the speaker had finished (#223). It
 * loads while they speak instead.
 */

const LOCAL_MODEL = "qwen3.8-2b-distill-q4_k_m";

const makeStream = () => {
  const track = {
    label: "Test microphone",
    getSettings: () => ({ deviceId: "test-device", sampleRate: 48000, channelCount: 1 }),
    stop: vi.fn(),
    readyState: "live",
  };
  return { active: true, getAudioTracks: () => [track], getTracks: () => [track] };
};

class MockMediaRecorder {
  state = "inactive";
  mimeType = "audio/webm";
  start = () => {
    this.state = "recording";
  };
  stop = () => {
    this.state = "inactive";
  };
  requestData = vi.fn();
}

describe("loading the local cleanup model while the user speaks", () => {
  let llamaServerStart: ReturnType<typeof vi.fn>;
  let manager: any;

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    (globalThis as any).localStorage = localStorageMock;
    localStorageMock.clear();
    localStorageMock.setItem("useReasoningModel", "true");
    localStorageMock.setItem("reasoningProvider", "local");
    localStorageMock.setItem("reasoningModel", LOCAL_MODEL);
    vi.mocked(ReasoningService.isAvailable).mockReset().mockResolvedValue(true);

    llamaServerStart = vi.fn().mockResolvedValue({ success: true });
    (window as any).electronAPI = { llamaServerStart };
    (globalThis as any).MediaRecorder = MockMediaRecorder;
    Object.defineProperty(globalThis, "navigator", {
      value: {
        mediaDevices: {
          enumerateDevices: vi.fn().mockResolvedValue([]),
          getUserMedia: vi.fn().mockResolvedValue(makeStream()),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      },
      writable: true,
      configurable: true,
    });

    manager = new AudioManager();
    manager._checkBetaFeatureAccess = () => true;
  });

  it("starts the selected model when a recording starts", async () => {
    await manager.startRecording();
    await settle();

    expect(llamaServerStart).toHaveBeenCalledExactlyOnceWith(LOCAL_MODEL);
  });

  it.each([
    ["cleanup is off", () => localStorageMock.setItem("useReasoningModel", "false")],
    ["no model is chosen", () => localStorageMock.removeItem("reasoningModel")],
    [
      "a cloud model cleans up",
      () => {
        localStorageMock.setItem("reasoningProvider", "openai");
        localStorageMock.setItem("reasoningModel", "gpt-5.6-luna");
      },
    ],
    ["a custom endpoint cleans up", () => localStorageMock.setItem("reasoningProvider", "custom")],
    ["beta features are off", () => (manager._checkBetaFeatureAccess = () => false)],
    ["the recording is a coding prompt", () => (manager.codingPromptSession = true)],
    [
      "no model is downloaded",
      () => vi.mocked(ReasoningService.isAvailable).mockResolvedValue(false),
    ],
  ])("loads nothing when %s", async (_why, arrange) => {
    arrange();

    await manager.startRecording();
    await settle();

    expect(manager.isRecording).toBe(true);
    expect(llamaServerStart).not.toHaveBeenCalled();
  });

  it("records as usual while the model loads, and when it cannot load", async () => {
    let fail: (error: Error) => void = () => {};
    llamaServerStart.mockReturnValue(new Promise((_, reject) => (fail = reject)));

    await expect(manager.startRecording()).resolves.toBe(true);
    await settle();
    expect(manager.isRecording).toBe(true);

    fail(new Error("no memory"));
    await settle();
    expect(manager.isRecording).toBe(true);
  });
});

describe("a model that is already loaded", () => {
  it("counts the new recording as use, so it is not unloaded before the cleanup", async () => {
    const server: any = new LlamaServerManager();
    server.ready = true;
    server.modelPath = "model.gguf";
    server.lastUsedTime = Date.now() - 599_000;

    await server.start("model.gguf");

    expect(Date.now() - server.lastUsedTime).toBeLessThan(5_000);
  });
});
