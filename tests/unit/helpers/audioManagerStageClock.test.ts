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
  buildWhisperContextHint: vi.fn(),
  buildFileIdentifierHint: vi.fn(),
}));

vi.mock("../../../src/utils/languageCompat", () => ({
  resolveTranscriptionLanguage: vi.fn(() => null),
}));

import AudioManager from "../../../src/helpers/audioManager";

const makeStream = () => ({
  active: true,
  getAudioTracks: () => [
    {
      label: "Test microphone",
      getSettings: () => ({ deviceId: "test-device", sampleRate: 48000, channelCount: 1 }),
      stop: vi.fn(),
      readyState: "live",
    },
  ],
  getTracks: () => [{ stop: vi.fn(), readyState: "live" }],
});

class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];

  state = "inactive";
  mimeType = "audio/webm";
  stream: ReturnType<typeof makeStream>;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void | Promise<void>) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  start = vi.fn(() => {
    this.state = "recording";
  });
  stop = vi.fn(() => {
    this.state = "inactive";
  });
  requestData = vi.fn();

  constructor(stream: ReturnType<typeof makeStream>) {
    this.stream = stream;
    MockMediaRecorder.instances.push(this);
  }
}

/**
 * The stop press starts a stage clock that processAudio takes for the
 * "Dictation stage timings" line. A dictation that ends any other way must drop
 * it, or the next dictation that reaches processAudio is timed from a stop
 * press long gone.
 */
describe("AudioManager stage clock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockMediaRecorder.instances = [];
    localStorageMock.clear();
    (globalThis as any).localStorage = localStorageMock;
    (window as any).electronAPI = {};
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
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const recordAndStop = async (manager: InstanceType<typeof AudioManager>) => {
    await manager.startRecording();
    const recorder = MockMediaRecorder.instances[0];
    recorder.ondataavailable?.({ data: new Blob(["spoken words"], { type: "audio/webm" }) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(manager.stopRecording()).toBe(true);
    expect((manager as any).pendingStageClock).not.toBeNull();
    return recorder;
  };

  const fireStop = async (recorder: MockMediaRecorder) => {
    const stopped = recorder.onstop?.();
    await vi.advanceTimersByTimeAsync(1000);
    await stopped;
  };

  it("drops the clock when the dictation is cancelled after the stop press", async () => {
    const manager = new AudioManager();
    const processAudio = vi.spyOn(manager, "processAudio").mockResolvedValue(undefined as never);
    const recorder = await recordAndStop(manager);

    manager.cancelRecording();
    await fireStop(recorder);

    expect(processAudio).not.toHaveBeenCalled();
    expect((manager as any).pendingStageClock).toBeNull();
  });

  it("drops the clock when the recording ends discarded", async () => {
    const manager = new AudioManager();
    vi.spyOn(manager, "processAudio").mockResolvedValue(undefined as never);
    const recorder = await recordAndStop(manager);

    (manager as any).discardCurrentRecording = true;
    await fireStop(recorder);

    expect((manager as any).pendingStageClock).toBeNull();
  });

  it("drops the clock when a long recording ends", async () => {
    const manager = new AudioManager();
    const processAudio = vi.spyOn(manager, "processAudio").mockResolvedValue(undefined as never);
    vi.spyOn(manager as any, "processLongSessionAudio").mockResolvedValue(undefined);
    const recorder = await recordAndStop(manager);

    (manager as any).longSession.active = true;
    await fireStop(recorder);

    expect(processAudio).not.toHaveBeenCalled();
    expect((manager as any).pendingStageClock).toBeNull();
  });

  it("keeps the clock for an ordinary dictation", async () => {
    const manager = new AudioManager();
    const processAudio = vi.spyOn(manager, "processAudio").mockResolvedValue(undefined as never);
    const recorder = await recordAndStop(manager);
    const clock = (manager as any).pendingStageClock;

    await fireStop(recorder);

    expect(processAudio).toHaveBeenCalledTimes(1);
    expect(clock.marks.finalDataReady).toBeTypeOf("number");
  });

  it("never throws from the stage line, which is written after the paste", () => {
    const manager = new AudioManager();
    const broken = {
      mark: () => {
        throw new Error("clock broke");
      },
      note: vi.fn(),
    };

    expect(() => (manager as any).logStageTimings(broken, { model: "large" })).not.toThrow();
  });
});
