import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shadowReach, toRegions } from "../../../src/utils/overlayDrawing";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const WindowManager = require("../../../src/helpers/windowManager");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { isGnomeXWaylandSession } = require("../../../src/helpers/linuxDisplay");

type Rect = { x: number; y: number; width: number; height: number };

// The 44 px button with its 4 px of slack, in the fixed 400x500 window.
const BUTTON = { x: 174, y: 394, width: 52, height: 52 };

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
  manager._overlayDrawnRegions = [];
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

  it("is exactly what the page says it draws, with no margin of its own", () => {
    const { manager, shapes } = buildManager({ shaped: true });
    const notice = { x: 70, y: 340, width: 260, height: 60 };
    manager.setMainWindowInteractivity(false);
    expect(manager.setOverlayDrawnRegions([BUTTON, notice])).toEqual({ success: true });
    expect(shapes().at(-1)).toEqual([BUTTON, notice]);

    // Where something can be clicked is no news: it is drawn as well.
    manager.setMainWindowInteractiveRegions("overlay-toasts", [notice]);
    expect(shapes()).toHaveLength(2);

    manager.setOverlayDrawnRegions([BUTTON]);
    expect(shapes().at(-1)).toEqual([BUTTON]);
  });

  it("stays inside the window, and keeps the button when nothing usable comes", () => {
    const { manager, shapes } = buildManager({ shaped: true });
    manager.setOverlayDrawnRegions([{ x: 300, y: 450, width: 200, height: 200 }]);
    expect(shapes().at(-1)).toEqual([{ x: 300, y: 450, width: 100, height: 50 }]);
    manager.setOverlayDrawnRegions("nonsense");
    expect(shapes().at(-1)).toEqual([BUTTON]);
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
    expect(manager.setOverlayDrawnRegions([BUTTON])).toEqual({ success: false });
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

describe("what the page reports as drawn", () => {
  const box = (left: number, top: number, right: number, bottom: number) => ({
    left,
    top,
    right,
    bottom,
  });

  it("rounds outwards and leaves out what another box already holds", () => {
    expect(
      toRegions([box(10.4, 20.2, 30.1, 40), box(12, 22, 20, 30), box(10.4, 20.2, 30.1, 40)])
    ).toEqual([{ x: 10, y: 20, width: 21, height: 20 }]);
  });

  it("never hands over more regions than the main process reads", () => {
    const many = Array.from({ length: 40 }, (_, i) => box(i * 10, 0, i * 10 + 5, 5));
    const regions = toRegions(many);
    expect(regions).toHaveLength(32);
    expect(Math.max(...regions.map((r) => r.x + r.width))).toBe(395);
  });

  it("counts a shadow by its blur, spread and offset, and no clear or inner one", () => {
    expect(shadowReach("rgba(0, 0, 0, 0.32) 0px 6px 18px 0px")).toEqual(box(18, 12, 18, 24));
    expect(
      shadowReach(
        "rgba(0, 0, 0, 0) 0px 0px 40px 0px, rgb(0, 0, 0) 0px 0px 9px 0px inset, oklab(0 0 0 / 0.4) 2px 0px 4px 1px"
      )
    ).toEqual(box(3, 5, 7, 5));
    expect(shadowReach("none")).toEqual(box(0, 0, 0, 0));
  });
});

describe("isGnomeXWaylandSession", () => {
  const commandLine = (value: string) => ({
    getSwitchValue: (name: string) => (name === "ozone-platform" ? value : ""),
  });
  const session = (type: string, desktop: string) => ({
    XDG_SESSION_TYPE: type,
    XDG_CURRENT_DESKTOP: desktop,
  });
  const gnome = session("wayland", "ubuntu:GNOME");

  it.each([
    ["the installed app on GNOME Wayland", "linux", gnome, "x11", true],
    ["the same app drawing through Wayland itself", "linux", gnome, "", false],
    ["GNOME on Xorg", "linux", session("x11", "ubuntu:GNOME"), "x11", false],
    ["KDE on Wayland", "linux", session("wayland", "KDE"), "x11", false],
    ["Windows", "win32", gnome, "x11", false],
    ["macOS", "darwin", gnome, "x11", false],
  ])("%s", (_name, platform, env, backend, expected) => {
    expect(isGnomeXWaylandSession({ platform, env, commandLine: commandLine(backend) })).toBe(
      expected
    );
  });
});
