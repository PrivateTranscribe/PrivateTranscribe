import { describe, expect, test, vi } from "vitest";
import {
  createPaintReporter,
  LINUX_PAINT_REPORT_FALLBACK_MS,
} from "../../../src/utils/paintReport";

/**
 * A window that is not on screen yet gets no animation frames on GNOME Wayland,
 * so a report that waits for two of them never arrives and the Control Panel
 * never shows (#182). These fake the frame queue and the timers.
 */
function setup(platform: string, framesRun: boolean) {
  const report = vi.fn();
  const frames: Array<() => void> = [];
  const timers: Array<{ callback: () => void; ms: number }> = [];
  const notify = createPaintReporter({
    platform,
    report,
    requestFrame: (callback) => {
      frames.push(callback);
    },
    setTimer: (callback, ms) => {
      timers.push({ callback, ms });
    },
  });
  const runFrames = () => {
    if (!framesRun) return;
    while (frames.length > 0) frames.shift()!();
  };
  return { notify, report, timers, runFrames };
}

describe("paint report", () => {
  test("reports after two animation frames where frames run", () => {
    const { notify, report, runFrames } = setup("win32", true);
    notify();
    expect(report).not.toHaveBeenCalled();
    runFrames();
    expect(report).toHaveBeenCalledTimes(1);
  });

  test("Windows and macOS start no timer, so the report still waits for a paint", () => {
    for (const platform of ["win32", "darwin"]) {
      const { notify, timers } = setup(platform, false);
      notify();
      expect(timers).toEqual([]);
    }
  });

  test("Linux reports from a timer when no frame ever runs", () => {
    const { notify, report, timers, runFrames } = setup("linux", false);
    notify();
    runFrames();
    expect(report).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(LINUX_PAINT_REPORT_FALLBACK_MS);
    timers[0].callback();
    expect(report).toHaveBeenCalledTimes(1);
  });

  test("Linux reports once when both the frames and the timer fire", () => {
    const { notify, report, timers, runFrames } = setup("linux", true);
    notify();
    runFrames();
    timers[0].callback();
    expect(report).toHaveBeenCalledTimes(1);
  });

  test("a second call starts nothing new", () => {
    const { notify, report, timers, runFrames } = setup("linux", true);
    notify();
    notify();
    expect(timers).toHaveLength(1);
    runFrames();
    expect(report).toHaveBeenCalledTimes(1);
  });
});
