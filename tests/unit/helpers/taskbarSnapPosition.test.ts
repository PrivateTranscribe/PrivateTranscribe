import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  BUTTON_HALF,
  BUTTON_OFFSET_X,
  BUTTON_OFFSET_Y,
  CONTAINER_H,
  CONTAINER_W,
  TASKBAR_SNAP_GAP,
  WindowPositionUtil,
} = require("../../../src/helpers/windowConfig.js");

const realPlatform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { value });
afterEach(() => setPlatform(realPlatform));

describe("WindowPositionUtil taskbar snap positioning", () => {
  beforeEach(() => setPlatform("win32"));

  test("bottom taskbar snap keeps the overlay button just inside the usable work area", () => {
    const display = {
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      workArea: { x: 0, y: 0, width: 800, height: 552 },
    };

    const pos = WindowPositionUtil.getTaskbarSnappedPosition(
      120,
      100,
      CONTAINER_W,
      CONTAINER_H,
      display
    );

    const workAreaBottom = display.workArea.y + display.workArea.height;
    const buttonBottom = pos.y + BUTTON_OFFSET_Y + BUTTON_HALF;
    expect(buttonBottom).toBe(workAreaBottom - TASKBAR_SNAP_GAP);
  });

  test("left taskbar snap keeps the overlay button just inside the usable work area", () => {
    const display = {
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      workArea: { x: 48, y: 0, width: 752, height: 600 },
    };

    const pos = WindowPositionUtil.getTaskbarSnappedPosition(
      200,
      100,
      CONTAINER_W,
      CONTAINER_H,
      display
    );

    const buttonLeft = pos.x + BUTTON_OFFSET_X - BUTTON_HALF;
    expect(buttonLeft).toBe(display.workArea.x + TASKBAR_SNAP_GAP);
  });

  test("auto-hidden taskbar fallback keeps the overlay button above the screen edge", () => {
    const display = {
      bounds: { x: 0, y: 0, width: 800, height: 600 },
      workArea: { x: 0, y: 0, width: 800, height: 600 },
    };

    const pos = WindowPositionUtil.getTaskbarSnappedPosition(
      120,
      100,
      CONTAINER_W,
      CONTAINER_H,
      display
    );

    const buttonBottom = pos.y + BUTTON_OFFSET_Y + BUTTON_HALF;
    expect(buttonBottom).toBe(display.workArea.y + display.workArea.height - TASKBAR_SNAP_GAP);
  });
});

/**
 * Nothing but the app keeps the overlay on screen on Linux (#218). This is
 * the work area of an Ubuntu PC at 150 % scaling, with the dock at the left.
 */
describe("the overlay window on Linux", () => {
  beforeEach(() => setPlatform("linux"));
  const display = {
    bounds: { x: 0, y: 0, width: 960, height: 600 },
    workArea: { x: 67, y: 32, width: 893, height: 568 },
  };
  const { workArea } = display;

  test.each([
    ["the dock's edge", -500, 100],
    ["the top right corner", 5000, -5000],
    ["the bottom", 300, 5000],
  ])("stays whole on screen when moved to %s", (_where, x, y) => {
    for (const pos of [
      WindowPositionUtil.clampPosition(x, y, CONTAINER_W, CONTAINER_H, workArea),
      WindowPositionUtil.getTaskbarSnappedPosition(x, y, CONTAINER_W, CONTAINER_H, display),
    ]) {
      expect(pos.x).toBeGreaterThanOrEqual(workArea.x);
      expect(pos.x + CONTAINER_W).toBeLessThanOrEqual(workArea.x + workArea.width);
      expect(pos.y).toBeGreaterThanOrEqual(workArea.y);
      expect(pos.y + CONTAINER_H).toBeLessThanOrEqual(workArea.y + workArea.height);
    }
  });
});
