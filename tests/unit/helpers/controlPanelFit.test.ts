import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Control Panel never opens or lands wider or taller than its screen
 * (#217), and a size that had to shrink comes back when there is room.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { keepControlPanelOnScreen, SETTLE_MS } = require("../../../src/helpers/controlPanelFit");

type Rect = { x: number; y: number; width: number; height: number };
const MINIMUM = { width: 960, height: 640 };
// Ubuntu 24.04 at 1024x768: the Dock on the left, the top bar above.
const SMALL = { id: 1, workArea: { x: 70, y: 32, width: 954, height: 736 } };
const UBUNTU = { id: 5, workArea: { x: 66, y: 32, width: 958, height: 736 } };
const LARGE = { id: 2, workArea: { x: 1024, y: 0, width: 2560, height: 1400 } };
const LEFT = { id: 3, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const RIGHT = { id: 4, workArea: { x: 1920, y: 0, width: 1920, height: 1040 } };

class FakeWindow extends EventEmitter {
  bounds: Rect;
  minimum = { ...MINIMUM };
  state = "normal";
  constructor(bounds: Rect) {
    super();
    this.bounds = bounds;
  }
  isDestroyed = () => false;
  isMinimized = () => this.state === "minimized";
  isMaximized = () => this.state === "maximized";
  isFullScreen = () => false;
  getBounds = () => ({ ...this.bounds });
  setBounds = vi.fn((bounds: Rect) => {
    this.bounds = { ...bounds };
  });
  setMinimumSize = (width: number, height: number) => {
    this.minimum = { width, height };
  };
}

function setup(bounds: Rect, first = SMALL, displays = 2, platform = "win32") {
  let display = first;
  const screen = Object.assign(new EventEmitter(), {
    getDisplayMatching: () => display,
    getAllDisplays: () => Array(displays).fill(display),
  });
  const win = new FakeWindow(bounds);
  keepControlPanelOnScreen(win, screen, MINIMUM, platform);
  const moveTo = (next: typeof SMALL, at: Partial<Rect> = {}) => {
    display = next;
    win.bounds = { ...win.bounds, ...at };
    win.emit("move");
    vi.advanceTimersByTime(SETTLE_MS);
  };
  return { win, screen, moveTo, setDisplay: (next: typeof SMALL) => (display = next) };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the Control Panel on a small screen", () => {
  it("opens within a 1024x768 work area, with a minimum that fits it", () => {
    const { win } = setup({ x: -88, y: -16, width: 1200, height: 800 });
    expect(win.bounds).toEqual({ x: 70, y: 32, width: 954, height: 736 });
    expect(win.minimum).toEqual({ width: 954, height: 640 });
  });

  // Ubuntu 24.04 at 1024x768, 15 December: GNOME maximised the window, and its
  // minimum of 958 plus Electron's border held it 32 px past the right edge.
  it("leaves room in the minimum for the border Electron adds on Linux", () => {
    const { win } = setup({ x: 66, y: 32, width: 960, height: 736 }, UBUNTU, 1, "linux");
    expect(win.minimum.width + 32).toBeLessThanOrEqual(UBUNTU.workArea.width);
    expect(win.bounds).toEqual(UBUNTU.workArea);
  });

  it("keeps the usual minimum on Linux where there is room for the border", () => {
    const { win } = setup({ x: 1700, y: 300, width: 1200, height: 800 }, LARGE, 1, "linux");
    expect(win.minimum).toEqual(MINIMUM);
  });

  it("keeps its usual size and minimum where there is room", () => {
    const { win } = setup({ x: 1700, y: 300, width: 1200, height: 800 }, LARGE);
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.minimum).toEqual(MINIMUM);
  });

  it("shrinks on a move to a small display, and grows back on the way home", () => {
    const { win, moveTo } = setup({ x: 1700, y: 300, width: 1200, height: 800 }, LARGE);
    moveTo(SMALL, { x: 10, y: 10 });
    expect(win.bounds).toEqual({ x: 70, y: 32, width: 954, height: 736 });
    moveTo(LARGE, { x: 1700, y: 300 });
    expect(win.bounds).toEqual({ x: 1700, y: 300, width: 1200, height: 800 });
    expect(win.minimum).toEqual(MINIMUM);
  });

  it("keeps a size the user chose while it was small", () => {
    const { win, moveTo } = setup({ x: -88, y: -16, width: 1200, height: 800 });
    win.bounds = { ...win.bounds, height: 650 };
    moveTo(LARGE, { x: 1700, y: 300 });
    expect(win.bounds).toMatchObject({ width: 954, height: 650 });
  });

  it("leaves a window the user spread over two screens alone", () => {
    const { win, moveTo } = setup({ x: 1100, y: 100, width: 1200, height: 800 }, LARGE);
    win.bounds = { x: 1100, y: 100, width: 3200, height: 900 };
    moveTo(LARGE, { x: 1050 });
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it("leaves it alone when the other screen becomes the one it is mostly on", () => {
    const { win, moveTo } = setup({ x: 300, y: 100, width: 1200, height: 800 }, LEFT);
    win.bounds = { x: 300, y: 100, width: 2600, height: 900 };
    moveTo(RIGHT, { x: 800 });
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.minimum).toEqual(MINIMUM);
  });

  it("only lowers the minimum when a spread window reaches a small screen", () => {
    const { win, moveTo } = setup({ x: 300, y: 100, width: 1200, height: 800 }, LEFT);
    win.bounds = { x: 300, y: 100, width: 2600, height: 900 };
    moveTo(SMALL, { x: -1800 });
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.minimum).toEqual({ width: 954, height: 640 });
  });

  it("fits a spread window once a small screen is the only one left", () => {
    const { win, moveTo } = setup({ x: 300, y: 100, width: 1200, height: 800 }, LEFT, 1);
    win.bounds = { x: 300, y: 100, width: 2600, height: 900 };
    moveTo(SMALL);
    expect(win.bounds).toMatchObject({ width: 954, height: 736 });
  });

  it("leaves a tall window alone on a screen that holds the usual minimum", () => {
    const { win, moveTo } = setup({ x: 1700, y: 100, width: 1200, height: 1300 }, LARGE);
    moveTo(LEFT, { x: 100 });
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it("follows a change of resolution or scaling", () => {
    const { win, screen, setDisplay } = setup({ x: 1700, y: 300, width: 1200, height: 800 }, LARGE);
    setDisplay({ id: 2, workArea: { x: 0, y: 0, width: 900, height: 560 } });
    screen.emit("display-metrics-changed");
    vi.advanceTimersByTime(SETTLE_MS);
    expect(win.bounds).toEqual({ x: 0, y: 0, width: 900, height: 560 });
    expect(win.minimum).toEqual({ width: 900, height: 560 });
  });

  // Ubuntu's work area at 1024x768 is 2 px narrower than the usual minimum.
  it("fits again when the resolution goes from small to large and back", () => {
    const { win, screen, setDisplay } = setup(
      { x: 100, y: 40, width: 960, height: 640 },
      UBUNTU,
      1,
      "linux"
    );
    const changeTo = (next: typeof SMALL, at: Partial<Rect>) => {
      setDisplay(next);
      win.bounds = { ...win.bounds, ...at };
      screen.emit("display-metrics-changed");
      vi.advanceTimersByTime(SETTLE_MS);
    };
    changeTo({ id: 5, workArea: { x: 66, y: 32, width: 1854, height: 1048 } }, {});
    expect(win.minimum).toEqual(MINIMUM);
    // The desktop grows the window to that minimum, and moves it as the screen shrinks.
    changeTo(UBUNTU, { x: 50, width: MINIMUM.width });
    expect(win.bounds).toEqual({ x: 66, y: 40, width: 958, height: 640 });
  });

  // GNOME leaves a maximised window at its old size, past the edges, for as long as
  // its minimum is larger than the screen (Ubuntu at 1024x768, 15 December).
  it("lowers the minimum of a maximised window when the screen gets too small", () => {
    const { win, screen, setDisplay } = setup(
      { x: 66, y: 32, width: 1200, height: 800 },
      LEFT,
      1,
      "linux"
    );
    win.state = "maximized";
    setDisplay(UBUNTU);
    screen.emit("display-metrics-changed");
    vi.advanceTimersByTime(SETTLE_MS);
    expect(win.minimum).toEqual({ width: 926, height: 640 });
    // On X11 Electron hands GNOME the new minimum only along with a new size.
    expect(win.setBounds).toHaveBeenCalledExactlyOnceWith(UBUNTU.workArea);

    // A desktop that keeps its own size is not asked over and over.
    win.bounds = { x: 4, y: 32, width: 992, height: 682 };
    win.emit("move");
    vi.advanceTimersByTime(SETTLE_MS);
    expect(win.setBounds).toHaveBeenCalledOnce();
  });

  it("gives the minimum back when a maximised window is restored on a large screen", () => {
    const { win, moveTo, setDisplay } = setup({ x: 1700, y: 300, width: 1200, height: 800 }, LARGE);
    win.state = "maximized";
    moveTo(SMALL);
    expect(win.minimum).toEqual({ width: 954, height: 640 });
    setDisplay(LARGE);
    win.state = "normal";
    win.emit("unmaximize");
    vi.advanceTimersByTime(SETTLE_MS);
    expect(win.minimum).toEqual(MINIMUM);
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it("leaves a maximised window alone on a screen that holds the usual minimum", () => {
    const { win, moveTo } = setup({ x: 1700, y: 300, width: 1200, height: 800 }, LARGE);
    win.setMinimumSize = vi.fn();
    win.state = "maximized";
    moveTo(LEFT);
    expect(win.setMinimumSize).not.toHaveBeenCalled();
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it("waits with a maximised window until it is restored", () => {
    const { win, moveTo } = setup({ x: 1700, y: 300, width: 1200, height: 800 }, LARGE);
    win.state = "maximized";
    moveTo(SMALL, { x: 70, y: 32 });
    expect(win.setBounds).not.toHaveBeenCalled();
    win.state = "normal";
    win.emit("unmaximize");
    vi.advanceTimersByTime(SETTLE_MS);
    expect(win.bounds).toMatchObject({ width: 954, height: 736 });
  });
});
