import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * After a paste that failed without a reason, the notice asked main which paste
 * tool it has, on every platform. The recorder refuses a new dictation until
 * the notice is out, so a slow answer swallowed the next hotkey press. Only
 * Linux needs the answer.
 */

const harness = vi.hoisted(() => ({
  effects: [] as Array<() => unknown>,
}));
vi.mock("react", () => ({
  default: { createElement: vi.fn() },
  useState: (value: unknown) => [value, vi.fn()],
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => unknown) => harness.effects.push(fn),
}));
vi.mock("../../../src/helpers/audioManager", () => ({
  MISSING_SECTION_MARKER: "missing",
  default: class {
    codingPromptSession = false;
    callbacks: Record<string, any> = {};
    state = {
      isRecording: false,
      isProcessing: false,
      isStartingRecording: false,
      isStoppingRecording: false,
    };
    getState = () => this.state;
    setCallbacks = vi.fn((callbacks) => {
      this.callbacks = callbacks;
    });
    startRecording = vi.fn(async () => {
      this.state.isRecording = true;
      return true;
    });
    stopRecording = vi.fn(() => {
      this.state.isRecording = false;
      this.state.isProcessing = true;
      return true;
    });
    cancelRecording = vi.fn(() => {
      this.state.isRecording = false;
    });
    saveTranscription = vi.fn(async () => true);
    safePaste = vi.fn(async () => ({ delivered: false, evidence: "absent" }));
    recordTranscriptionActivity = vi.fn(async () => {});
    cleanup = vi.fn();
  },
}));
vi.mock("../../../src/utils/analytics", () => ({
  trackAnalyticsEvent: vi.fn(),
  trackAnalyticsEventOnce: vi.fn(),
  buildTranscriptionAnalyticsProperties: vi.fn(() => ({})),
}));
import { useAudioRecording } from "../../../src/hooks/useAudioRecording";

function mount(platform: string) {
  const bridge: Record<string, any> = {
    getPlatform: () => platform,
    onToggleDictation: vi.fn(() => vi.fn()),
    notifyDictationCompleted: vi.fn(async () => {}),
    writeClipboard: vi.fn(async () => {}),
    checkPasteTools: vi.fn(async () => ({ method: "gnome-remote-desktop" })),
  };
  vi.stubGlobal("window", { electronAPI: bridge });
  const toast = vi.fn();
  const hook = useAudioRecording(toast);
  harness.effects.forEach((fn) => fn());
  const complete = () =>
    (hook.audioManagerRef.current as any).callbacks.onTranscriptionComplete({
      success: true,
      text: "hello from the paste test",
      durationSeconds: 2,
    });
  return { bridge, toast, complete };
}

beforeEach(() => {
  harness.effects = [];
  const settings: Record<string, string> = { enableVariableSnapping: "false" };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => settings[key] ?? null,
    setItem: () => {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the notice after a paste that failed without a reason", () => {
  it("waits for no answer on Windows", async () => {
    const { bridge, toast, complete } = mount("win32");
    bridge.checkPasteTools = vi.fn(() => new Promise(() => {}));
    await complete();
    expect(bridge.checkPasteTools).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Text copied",
        description: expect.stringContaining("Ctrl+V"),
      })
    );
  });

  it("names GNOME's keys on GNOME Wayland", async () => {
    const { bridge, toast, complete } = mount("linux");
    await complete();
    expect(bridge.checkPasteTools).toHaveBeenCalledOnce();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ description: expect.stringContaining("Shift+Insert") })
    );
  });
});
