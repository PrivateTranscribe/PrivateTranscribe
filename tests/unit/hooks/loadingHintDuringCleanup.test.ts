import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The first dictation after launch says "Loading the speech model" when it is
 * still working after four seconds. AI cleanup runs after the speech model has
 * answered, so a slow cleanup must not bring that hint up, nor keep it (#223).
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
    callbacks: Record<string, any> = {};
    getState = () => ({});
    setCallbacks = (callbacks: Record<string, any>) => {
      this.callbacks = callbacks;
    };
    cleanup = vi.fn();
  },
}));
vi.mock("../../../src/utils/analytics", () => ({
  trackAnalyticsEvent: vi.fn(),
  trackAnalyticsEventOnce: vi.fn(),
  buildTranscriptionAnalyticsProperties: vi.fn(() => ({})),
}));
import { useAudioRecording } from "../../../src/hooks/useAudioRecording";

const HINT = "Loading the speech model";

function mount() {
  const listener = () => vi.fn(() => vi.fn());
  vi.stubGlobal("window", {
    electronAPI: {
      onToggleDictation: listener(),
      onStartDictation: listener(),
      onStopDictation: listener(),
    },
  });
  const toast = vi.fn((_options: { title: string }) => "toast-1");
  const dismissToast = vi.fn();
  const hook = useAudioRecording(toast, { dismissToast });
  harness.effects.forEach((fn) => fn());
  const { onStateChange } = hook.audioManagerRef.current.callbacks;
  const hints = () => toast.mock.calls.filter(([options]) => options.title === HINT).length;
  return { onStateChange, dismissToast, hints };
}

const transcribing = { isRecording: false, isProcessing: true, isCleaningUp: false };
const cleaningUp = { isRecording: false, isProcessing: true, isCleaningUp: true };
const idle = { isRecording: false, isProcessing: false, isCleaningUp: false };

beforeEach(() => {
  vi.useFakeTimers();
  harness.effects = [];
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (key === "useLocalWhisper" ? "true" : null),
    setItem: () => {},
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the loading hint on the first dictation", () => {
  it("still shows when the speech model itself is slow", () => {
    const { onStateChange, hints } = mount();
    onStateChange(transcribing);
    vi.advanceTimersByTime(4_000);
    expect(hints()).toBe(1);
  });

  it("stays away while cleanup is what takes the time, and after it", () => {
    const { onStateChange, hints } = mount();
    onStateChange(transcribing);
    vi.advanceTimersByTime(1_000);
    onStateChange(cleaningUp);
    vi.advanceTimersByTime(20_000);
    // Cleanup is over, and the text is on its way to the paste.
    onStateChange(transcribing);
    vi.advanceTimersByTime(10_000);
    expect(hints()).toBe(0);
  });

  it("is taken down when cleanup starts", () => {
    const { onStateChange, dismissToast } = mount();
    onStateChange(transcribing);
    vi.advanceTimersByTime(4_000);
    expect(dismissToast).not.toHaveBeenCalled();

    onStateChange(cleaningUp);

    expect(dismissToast).toHaveBeenCalledExactlyOnceWith("toast-1");
  });

  it("takes nothing down when it never showed", () => {
    const { onStateChange, dismissToast } = mount();
    onStateChange(transcribing);
    onStateChange(cleaningUp);
    onStateChange(idle);
    expect(dismissToast).not.toHaveBeenCalled();
  });
});
