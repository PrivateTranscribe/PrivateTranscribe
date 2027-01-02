import { afterEach, describe, expect, it, vi } from "vitest";

const { createWindowsHoldDictation } = require("../../../src/helpers/windowsHoldDictation");

/**
 * A window manager with the overlay off. The first start creates the window and
 * sends once it has loaded; anything sent while it loads is lost, as
 * windowManager assigns mainWindow before the load finishes. The "renderer"
 * keeps the hold number the way useAudioRecording does.
 */
function overlayOffWindow() {
  const log: string[] = [];
  let state: "none" | "loading" | "ready" = "none";
  let finishLoad = () => {};
  const renderer = { recordingHold: null as number | null };

  const deliver = (message: string, hold?: number) => {
    if (state !== "ready") {
      log.push(`DROPPED ${message} ${hold ?? ""}`.trim());
      return;
    }
    log.push(`${message} ${hold ?? ""}`.trim());
    if (message === "start" && renderer.recordingHold === null) renderer.recordingHold = hold ?? 0;
    if (message === "cancel" && hold !== undefined && renderer.recordingHold === hold) {
      renderer.recordingHold = null;
    }
    if (message === "stop") renderer.recordingHold = null;
  };

  const windowManager = {
    sendToggleDictation: vi.fn(),
    sendStartDictation: vi.fn(async (hold: number) => {
      if (state === "none") {
        state = "loading";
        await new Promise<void>((resolve) => {
          finishLoad = () => {
            state = "ready";
            resolve();
          };
        });
      }
      deliver("start", hold);
    }),
    sendStopDictation: vi.fn(() => deliver("stop")),
    sendCancelDictation: vi.fn((hold: number) => deliver("cancel", hold)),
  };

  return { windowManager, renderer, log, finishLoad: () => finishLoad() };
}

const logger = { debug: () => {}, warn: () => {} };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createWindowsHoldDictation", () => {
  it("cancels a hold's recording even when a newer hold began while the window loaded", async () => {
    const window = overlayOffWindow();
    const hold = createWindowsHoldDictation({ windowManager: window.windowManager, logger });

    hold.onHoldStart(); // hold 1 creates the window
    hold.onHoldCancel(); // a click: cancel 1 is lost in the load
    hold.onHoldStart(); // hold 2 starts during the load: start 2 is lost
    window.finishLoad(); // start 1 arrives and begins a recording
    await settle();
    hold.onHoldCancel(); // cancel 2 does not match hold 1

    expect(window.log).toEqual([
      "DROPPED cancel 1",
      "DROPPED start 2",
      "start 1",
      "cancel 1",
      "cancel 2",
    ]);
    expect(window.renderer.recordingHold).toBeNull();
  });

  it("still stops a released hold whose start arrived late", async () => {
    const window = overlayOffWindow();
    const hold = createWindowsHoldDictation({ windowManager: window.windowManager, logger });

    hold.onHoldStart();
    hold.onHoldEnd();
    window.finishLoad();
    await settle();

    expect(window.log).toEqual(["DROPPED stop", "start 1", "stop"]);
    expect(window.renderer.recordingHold).toBeNull();
  });

  it("forgets a cancelled hold once its cancel is sent again", async () => {
    const window = overlayOffWindow();
    const hold = createWindowsHoldDictation({ windowManager: window.windowManager, logger });

    hold.onHoldStart();
    hold.onHoldCancel();
    window.finishLoad();
    await settle();
    hold.onHoldStart(); // hold 2, window ready
    await settle();

    expect(window.log).toEqual(["DROPPED cancel 1", "start 1", "cancel 1", "start 2"]);
    expect(window.renderer.recordingHold).toBe(2);
  });
});

describe("a lock while a dictation records", () => {
  const { discardDictationOnLock } = require("../../../src/helpers/windowsHoldDictation");
  const ActivationGestureController = require("../../../src/helpers/activationGestureController");
  const { EventEmitter } = require("node:events");

  function heldKey(mode: "push" | "tapHold" | "tap") {
    vi.useFakeTimers();
    const windowManager = {
      sendToggleDictation: vi.fn(),
      sendStartDictation: vi.fn(async () => {}),
      sendStopDictation: vi.fn(),
      sendCancelDictation: vi.fn(),
      sendDiscardDictation: vi.fn(),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const gestureController = new ActivationGestureController({
      mode,
      ...createWindowsHoldDictation({ windowManager, logger }),
    });
    const powerMonitor = new EventEmitter();
    discardDictationOnLock({ powerMonitor, gestureController, windowManager, logger });
    return { windowManager, gestureController, powerMonitor, logger };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("throws the held recording away and pastes nothing", async () => {
    const { windowManager, gestureController, powerMonitor } = heldKey("push");
    gestureController.keyDown();
    vi.advanceTimersByTime(200);
    await Promise.resolve();
    expect(windowManager.sendStartDictation).toHaveBeenCalledWith(1);

    powerMonitor.emit("lock-screen");
    // The release the lock screen swallowed, or the next one, does nothing.
    gestureController.keyUp();

    expect(windowManager.sendCancelDictation).toHaveBeenCalledWith(1);
    expect(windowManager.sendStopDictation).not.toHaveBeenCalled();
  });

  it("tells the overlay of the lock before it cancels the hold", async () => {
    const { windowManager, gestureController, powerMonitor } = heldKey("push");
    gestureController.keyDown();
    vi.advanceTimersByTime(200);
    await Promise.resolve();

    powerMonitor.emit("lock-screen");

    // The overlay must still hold the hold's token when the lock reaches it.
    expect(windowManager.sendDiscardDictation.mock.invocationCallOrder[0]).toBeLessThan(
      windowManager.sendCancelDictation.mock.invocationCallOrder[0]
    );
  });

  it("drops a Tap-or-hold press before it starts anything", () => {
    const { windowManager, gestureController, powerMonitor } = heldKey("tapHold");
    gestureController.keyDown();
    vi.advanceTimersByTime(50);

    powerMonitor.emit("lock-screen");
    vi.advanceTimersByTime(500);
    gestureController.keyUp();

    expect(windowManager.sendStartDictation).not.toHaveBeenCalled();
    expect(windowManager.sendToggleDictation).not.toHaveBeenCalled();
    expect(windowManager.sendCancelDictation).not.toHaveBeenCalled();
  });

  it("tells the overlay, which ends a hands-free recording a tap started", () => {
    const { windowManager, gestureController, powerMonitor } = heldKey("tap");
    gestureController.keyDown();
    gestureController.keyUp();
    expect(windowManager.sendToggleDictation).toHaveBeenCalledTimes(1);

    powerMonitor.emit("lock-screen");

    // Discard, never stop: a stop would transcribe and paste onto the lock screen.
    expect(windowManager.sendDiscardDictation).toHaveBeenCalledTimes(1);
    expect(windowManager.sendStopDictation).not.toHaveBeenCalled();
    expect(windowManager.sendToggleDictation).toHaveBeenCalledTimes(1);
  });
});

/**
 * Electron has no lock event on Linux. GNOME's own signal was watched only
 * while the hold shortcut held a key down, so a hands-free dictation kept the
 * microphone open behind the lock screen and the next tap pasted all of it.
 */
describe("a lock on GNOME while a dictation records", () => {
  const {
    createWindowsHoldDictation: createHoldDictation,
    discardDictationOnLinuxLock,
  } = require("../../../src/helpers/windowsHoldDictation");
  const ActivationGestureController = require("../../../src/helpers/activationGestureController");
  const { EventEmitter } = require("node:events");
  const LOCK = "/org/gnome/ScreenSaver|org.gnome.ScreenSaver|ActiveChanged";

  async function gnome({
    mode = "tap",
    platform = "linux",
    matchError = null as Error | null,
    loadDbus = null as null | (() => unknown),
  } = {}) {
    const windowManager = {
      sendToggleDictation: vi.fn(),
      sendStartDictation: vi.fn(async () => {}),
      sendStopDictation: vi.fn(),
      sendCancelDictation: vi.fn(),
      sendDiscardDictation: vi.fn(),
      notifyScreenUnlocked: vi.fn(),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const gestureController = new ActivationGestureController({
      mode,
      ...createHoldDictation({ windowManager, logger }),
    });
    const matches: string[] = [];
    const bus = {
      connection: new EventEmitter(),
      signals: new EventEmitter(),
      mangle: (...parts: string[]) => parts.join("|"),
      addMatch: (match: string, done: (error: Error | null) => void) => {
        matches.push(match);
        done(matchError);
      },
    };
    const watching = await discardDictationOnLinuxLock({
      gestureController,
      windowManager,
      logger,
      platform,
      loadDbus: loadDbus ?? (() => ({ sessionBus: () => bus })),
    });
    return { windowManager, gestureController, bus, matches, logger, watching };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends a hands-free recording a tap started, with no key held", async () => {
    const { windowManager, bus, matches, watching } = await gnome();
    expect(watching).toBe(true);
    expect(matches).toEqual([
      "type='signal',sender='org.gnome.ScreenSaver',interface='org.gnome.ScreenSaver',member='ActiveChanged'",
    ]);

    bus.signals.emit(LOCK, [true]);

    // Discard, never stop: a stop would transcribe and paste.
    expect(windowManager.sendDiscardDictation).toHaveBeenCalledTimes(1);
    expect(windowManager.sendStopDictation).not.toHaveBeenCalled();
    expect(windowManager.sendToggleDictation).not.toHaveBeenCalled();
    expect(windowManager.notifyScreenUnlocked).not.toHaveBeenCalled();
  });

  it("passes the unlock on, so the notice about the lock can show and go", async () => {
    const { windowManager, bus } = await gnome();
    bus.signals.emit(LOCK, [true]);
    bus.signals.emit(LOCK, [false]);
    expect(windowManager.notifyScreenUnlocked).toHaveBeenCalledTimes(1);
    expect(windowManager.sendDiscardDictation).toHaveBeenCalledTimes(1);
  });

  it("still throws a held recording away, once, and tells the overlay first", async () => {
    vi.useFakeTimers();
    const { windowManager, gestureController, bus } = await gnome({ mode: "push" });
    gestureController.keyDown();
    vi.advanceTimersByTime(200);
    await Promise.resolve();
    expect(windowManager.sendStartDictation).toHaveBeenCalledWith(1);

    bus.signals.emit(LOCK, [true]);

    expect(windowManager.sendDiscardDictation).toHaveBeenCalledTimes(1);
    expect(windowManager.sendCancelDictation).toHaveBeenCalledWith(1);
    expect(windowManager.sendStopDictation).not.toHaveBeenCalled();
    expect(windowManager.sendDiscardDictation.mock.invocationCallOrder[0]).toBeLessThan(
      windowManager.sendCancelDictation.mock.invocationCallOrder[0]
    );
  });

  it("says so in the log when it cannot watch, and never throws", async () => {
    const refused = await gnome({ matchError: new Error("refused") });
    expect(refused.watching).toBe(false);
    expect(refused.logger.warn).toHaveBeenCalledTimes(1);

    const noBus = await gnome({
      loadDbus: () => {
        throw new Error("no session bus");
      },
    });
    expect(noBus.watching).toBe(false);
    expect(() => refused.bus.connection.emit("error", new Error("gone"))).not.toThrow();
  });

  it("leaves Windows to Electron's own lock event", async () => {
    const loadDbus = vi.fn();
    expect((await gnome({ platform: "win32", loadDbus })).watching).toBe(false);
    expect(loadDbus).not.toHaveBeenCalled();
  });
});
