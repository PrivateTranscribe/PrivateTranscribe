import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const WindowManager = require("../../../src/helpers/windowManager");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { overlayShapeRects } = require("../../../src/helpers/overlayHitTest");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { isXWaylandSession } = require("../../../src/helpers/linuxDisplay");

type Rect = { x: number; y: number; width: number; height: number };

// The 44 px button with its 4 px of slack, in the fixed 400x500 window.
const BUTTON = { x: 174, y: 394, width: 52, height: 52 };

const covers = (shape: Rect[], rect: Rect) =>
  shape.some(
    (r) =>
      r.x <= rect.x &&
      r.y <= rect.y &&
      r.x + r.width >= rect.x + rect.width &&
      r.y + r.height >= rect.y + rect.height
  );

/** A manager whose window records every native mouse and shape call in order. */
function buildManager({ shaped }: { shaped: boolean }) {
  // The real constructor touches Electron's singletons, which vitest lacks.
  const manager = Object.create(WindowManager.prototype);
  const calls: Array<[string, unknown]> = [];
  manager.mainWindow = {
    isDestroyed: () => false,
    isVisible: () => true,
    getContentBounds: () => ({ x: 0, y: 0, width: 400, height: 500 }),
    setIgnoreMouseEvents: (ignore: boolean) => calls.push(["ignore", ignore]),
    setShape: (rects: Rect[]) => calls.push(["shape", rects]),
  };
  manager.overlayMode = "shown";
  manager.isMainWindowInteractive = false;
  manager._overlayMouseCaptured = null;
  manager._overlayInteractiveRegions = new Map();
  manager._overlayVisibleRegions = new Map();
  manager._overlayShapeKey = null;
  manager._hoverInteractivityTimer = null;
  manager._interactivityRefreshTimer = null;
  manager._deferredInteractivityRefreshTimer = null;
  manager._lastInteractivityRefreshAt = 0;
  manager.dragManager = { isDragActive: () => false };
  // No screen in vitest: the pointer is nowhere near the overlay.
  manager._isCursorOverOverlayButton = () => false;
  manager._isCursorOverOverlayInteractiveRegion = () => false;
  if (shaped) manager._usesOverlayShape = () => true;
  const shapes = () =>
    calls.filter(([name]) => name === "shape").map(([, rects]) => rects as Rect[]);
  return { manager, calls, shapes };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T08:00:00Z"));
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("the overlay on GNOME Wayland (#240)", () => {
  it("is clickable on the button from the start, without asking for the pointer", () => {
    const { manager, calls } = buildManager({ shaped: true });
    manager.setMainWindowInteractivity(false);

    expect(calls).toEqual([
      ["ignore", false],
      ["shape", [BUTTON]],
    ]);
    vi.advanceTimersByTime(1000);
    expect(manager._hoverInteractivityTimer).toBeNull();
  });

  it("never ignores the mouse, whatever the overlay does", () => {
    const { manager, calls } = buildManager({ shaped: true });
    manager.setMainWindowInteractivity(false);
    manager.setMainWindowInteractivity(true);
    manager.setMainWindowInteractivity(false);
    manager.setMainWindowInteractiveRegions("overlay-toasts", []);
    manager.refreshMainWindowInteractivity("resume");
    manager._resumeHoverInteractivityProbe();
    vi.advanceTimersByTime(10_000);

    expect(calls.filter(([name, ignore]) => name === "ignore" && ignore)).toEqual([]);
  });

  it("takes in a notice with its buttons while it shows, and drops it afterwards", () => {
    const { manager, shapes } = buildManager({ shaped: true });
    const toast = { x: 56, y: 300, width: 320, height: 60 };
    manager.setMainWindowInteractivity(false);
    manager.setMainWindowInteractiveRegions("overlay-toasts", [toast]);
    expect(covers(shapes().at(-1)!, toast)).toBe(true);
    expect(covers(shapes().at(-1)!, BUTTON)).toBe(true);

    manager.setMainWindowInteractiveRegions("overlay-toasts", []);
    expect(shapes().at(-1)).toEqual([BUTTON]);
  });

  it("holds the whole recording glow, which would otherwise be cut off", () => {
    const { manager, shapes } = buildManager({ shaped: true });
    manager.setMainWindowInteractivity(false);
    // The renderer publishes the 44 px button. MicHalo is 68 px, scaled up to 1.55.
    manager.setMainWindowVisibleRegions("overlay-drawn", [
      { x: 178, y: 398, width: 44, height: 44 },
    ]);
    const halo = 68 * 1.55;
    expect(
      covers(shapes().at(-1)!, {
        x: 200 - halo / 2,
        y: 420 - halo / 2,
        width: halo,
        height: halo,
      })
    ).toBe(true);
  });

  it("sets the shape once per change, and again after a display change", () => {
    const { manager, shapes } = buildManager({ shaped: true });
    manager.setMainWindowInteractivity(false);
    manager.setMainWindowInteractivity(false);
    expect(shapes()).toHaveLength(1);

    manager.refreshMainWindowInteractivity("display-metrics-changed");
    expect(shapes()).toHaveLength(2);
  });
});

describe("the overlay everywhere else", () => {
  it("never sets a shape and keeps passing clicks through until the pointer is on it", () => {
    const { manager, calls } = buildManager({ shaped: false });
    manager.setMainWindowInteractivity(false);
    manager.setMainWindowInteractiveRegions("overlay-toasts", [
      { x: 56, y: 300, width: 320, height: 60 },
    ]);
    expect(manager.setMainWindowVisibleRegions("overlay-drawn", [])).toEqual({ success: false });
    expect(calls).toEqual([["ignore", true]]);

    manager._isCursorOverOverlayButton = () => true;
    vi.advanceTimersByTime(60);
    manager._isCursorOverOverlayButton = () => false;
    vi.advanceTimersByTime(60);
    expect(calls).toEqual([
      ["ignore", true],
      ["ignore", false],
      ["ignore", true],
    ]);

    manager.refreshMainWindowInteractivity("resume");
    vi.advanceTimersByTime(20);
    expect(calls.slice(3)).toEqual([["ignore", false]]);
    manager._stopHoverInteractivityProbe();
  });
});

describe("overlayShapeRects", () => {
  it("pads, rounds outwards and stays inside the window", () => {
    expect(
      overlayShapeRects([{ x: 10.4, y: 460.2, width: 20.3, height: 30 }], 8, {
        width: 400,
        height: 500,
      })
    ).toEqual([{ x: 2, y: 452, width: 37, height: 47 }]);
  });
});

describe("isXWaylandSession", () => {
  const commandLine = (value: string) => ({
    getSwitchValue: (name: string) => (name === "ozone-platform" ? value : ""),
  });
  const wayland = { XDG_SESSION_TYPE: "wayland" };

  it("is true only for an X11 client on a Wayland desktop", () => {
    const x11 = commandLine("x11");
    expect(isXWaylandSession({ platform: "linux", env: wayland, commandLine: x11 })).toBe(true);
    expect(
      isXWaylandSession({ platform: "linux", env: wayland, commandLine: commandLine("") })
    ).toBe(false);
    expect(
      isXWaylandSession({ platform: "linux", env: { XDG_SESSION_TYPE: "x11" }, commandLine: x11 })
    ).toBe(false);
  });

  it("is never true on Windows or macOS", () => {
    for (const platform of ["win32", "darwin"]) {
      expect(isXWaylandSession({ platform, env: wayland, commandLine: commandLine("x11") })).toBe(
        false
      );
    }
  });
});
