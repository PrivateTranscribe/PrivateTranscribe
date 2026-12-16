import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The PC locks during a dictation. A held key's recording is discarded (#155).
 * A hands-free dictation ends at the lock and its text goes to History and the
 * clipboard without a paste, and so does one already being transcribed. The
 * notice waits for the unlock, since a toast on the lock screen goes unseen.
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
    safePaste = vi.fn(async () => ({ delivered: true, dispatched: true }));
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

const LOCK_TITLE = "The PC locked during this dictation";

function mount() {
  const events: Record<string, (arg?: any) => void> = {};
  const bridge: Record<string, any> = Object.fromEntries(
    [
      "onToggleDictation",
      "onStartDictation",
      "onStopDictation",
      "onCancelDictation",
      "onDiscardDictation",
      "onSystemResumed",
    ].map((name) => [
      name,
      vi.fn((fn) => {
        events[name] = fn;
        return vi.fn();
      }),
    ])
  );
  bridge.notifyDictationCompleted = vi.fn(async () => {});
  bridge.writeClipboard = vi.fn(async () => {});
  vi.stubGlobal("window", { electronAPI: bridge });
  const toast = vi.fn();
  const hook = useAudioRecording(toast);
  harness.effects.forEach((fn) => fn());
  const manager = hook.audioManagerRef.current;
  const complete = async (text = "hello from the lock test") => {
    manager.state.isProcessing = false;
    return manager.callbacks.onTranscriptionComplete({ success: true, text, durationSeconds: 2 });
  };
  const lockToasts = () =>
    toast.mock.calls.filter(([options]) => options?.title === LOCK_TITLE).length;
  const lockNoticeText = () =>
    toast.mock.calls.find(([options]) => options?.title === LOCK_TITLE)?.[0]?.description;
  return { manager, events, bridge, toast, complete, lockToasts, lockNoticeText };
}

async function startHandsFree(events: Record<string, (arg?: any) => void>) {
  events.onToggleDictation();
  await Promise.resolve();
}

let settings: Record<string, string> = {};

beforeEach(() => {
  harness.effects = [];
  // Snapping off keeps the test on the delivery path.
  settings = { enableVariableSnapping: "false" };
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => settings[key] ?? null,
    setItem: () => {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the PC locks during a dictation", () => {
  it("discards a recording a held key started", async () => {
    const { manager, events, complete } = mount();
    events.onStartDictation(1);
    await Promise.resolve();

    events.onDiscardDictation();

    expect(manager.cancelRecording).toHaveBeenCalledOnce();
    expect(manager.stopRecording).not.toHaveBeenCalled();
    // A later dictation is not touched by the lock.
    await startHandsFree(events);
    events.onToggleDictation();
    await complete();
    expect(manager.safePaste).toHaveBeenCalledOnce();
  });

  it("discards a held recording when the hold's own cancel follows the lock", async () => {
    const { manager, events } = mount();
    events.onStartDictation(1);
    await Promise.resolve();

    // Main's order: the lock first, then the cancel for the hold.
    events.onDiscardDictation();
    events.onCancelDictation(1);

    expect(manager.cancelRecording).toHaveBeenCalledOnce();
    expect(manager.stopRecording).not.toHaveBeenCalled();
  });

  it("discards a held recording that is still starting when the PC locks", async () => {
    const { manager, events } = mount();
    // The microphone has not opened yet.
    manager.startRecording.mockImplementationOnce(() => {
      manager.state.isStartingRecording = true;
      return new Promise(() => {});
    });
    events.onStartDictation(1);
    await Promise.resolve();

    events.onDiscardDictation();
    events.onCancelDictation(1);

    expect(manager.cancelRecording).toHaveBeenCalledOnce();
    expect(manager.stopRecording).not.toHaveBeenCalled();
  });

  it("ends a hands-free dictation and keeps its text without pasting it", async () => {
    const { manager, events, bridge, complete, lockToasts } = mount();
    await startHandsFree(events);

    events.onDiscardDictation();

    expect(manager.stopRecording).toHaveBeenCalledOnce();
    expect(manager.cancelRecording).not.toHaveBeenCalled();

    await complete("words spoken before the lock");
    expect(manager.saveTranscription).toHaveBeenCalledWith("words spoken before the lock", 2);
    expect(bridge.writeClipboard).toHaveBeenCalledWith("words spoken before the lock");
    expect(manager.safePaste).not.toHaveBeenCalled();

    // The notice waits for the unlock.
    expect(lockToasts()).toBe(0);
    events.onSystemResumed({ reason: "unlock-screen" });
    expect(lockToasts()).toBe(1);
  });

  it("shows the notice at once when the unlock came before the text", async () => {
    const { events, complete, lockToasts } = mount();
    await startHandsFree(events);
    events.onDiscardDictation();
    events.onSystemResumed({ reason: "unlock-screen" });

    await complete();

    expect(lockToasts()).toBe(1);
  });

  it("names only the clipboard when History is off", async () => {
    settings.historyLimit = "0";
    const { manager, events, complete, lockNoticeText } = mount();
    await startHandsFree(events);
    events.onDiscardDictation();
    events.onSystemResumed({ reason: "unlock-screen" });

    await complete();

    expect(manager.saveTranscription).not.toHaveBeenCalled();
    expect(lockNoticeText()).toBe("The text is on the clipboard.");
  });

  it("drops a spoken send word from an agent-mode dictation the lock ended", async () => {
    settings.experimentalFeatures = "true";
    settings.agentModeDictationEnabled = "true";
    const { manager, events, bridge, complete } = mount();
    await startHandsFree(events);
    events.onDiscardDictation();

    await complete("fix the failing test and send");

    expect(bridge.writeClipboard).toHaveBeenCalledWith("fix the failing test");
    expect(manager.saveTranscription).toHaveBeenCalledWith("fix the failing test", 2);
    expect(manager.safePaste).not.toHaveBeenCalled();
  });

  it("does not paste a dictation that was already being transcribed", async () => {
    const { manager, events, bridge, complete } = mount();
    await startHandsFree(events);
    events.onToggleDictation();
    expect(manager.getState().isProcessing).toBe(true);

    events.onDiscardDictation();
    expect(manager.stopRecording).toHaveBeenCalledOnce();

    await complete("already on its way");
    expect(manager.safePaste).not.toHaveBeenCalled();
    expect(manager.saveTranscription).toHaveBeenCalledOnce();
    expect(bridge.writeClipboard).toHaveBeenCalledWith("already on its way");
  });

  it("pastes the next dictation after a lock-ended one completed", async () => {
    const { manager, events, complete } = mount();
    await startHandsFree(events);
    events.onDiscardDictation();
    await complete();

    await startHandsFree(events);
    events.onToggleDictation();
    await complete();

    expect(manager.safePaste).toHaveBeenCalledOnce();
  });

  it("forgets the lock after an error", async () => {
    const { manager, events, complete } = mount();
    await startHandsFree(events);
    events.onDiscardDictation();
    manager.state.isProcessing = false;
    manager.callbacks.onError({ title: "Transcription failed", description: "test" });

    await startHandsFree(events);
    events.onToggleDictation();
    await complete();

    expect(manager.safePaste).toHaveBeenCalledOnce();
  });

  it("forgets the lock when its dictation never completes, such as a cancel", async () => {
    const { manager, events, complete } = mount();
    await startHandsFree(events);
    events.onDiscardDictation();
    // Cancelled, or no audio: no completion arrives for the lock-ended dictation.
    manager.state.isProcessing = false;

    await startHandsFree(events);
    events.onToggleDictation();
    await complete();

    expect(manager.safePaste).toHaveBeenCalledOnce();
  });

  it("does nothing when nothing is recording", () => {
    const { manager, events } = mount();

    events.onDiscardDictation();

    expect(manager.cancelRecording).not.toHaveBeenCalled();
    expect(manager.stopRecording).not.toHaveBeenCalled();
  });
});
