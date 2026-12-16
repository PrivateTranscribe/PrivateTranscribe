import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { quitBeforeShutdown, quitAfterLogOut } = require("../../../src/helpers/linuxShutdown");

function setUp(platform: string) {
  const powerMonitor = new EventEmitter();
  const order: string[] = [];
  const app = { quit: () => order.push("quit") };
  quitBeforeShutdown({ app, powerMonitor, platform });
  return { powerMonitor, order };
}

describe("quitBeforeShutdown (#241)", () => {
  it("holds the shutdown back on Linux and quits the normal way", () => {
    const { powerMonitor, order } = setUp("linux");
    powerMonitor.emit("shutdown", { preventDefault: () => order.push("hold") });
    expect(order).toEqual(["hold", "quit"]);
  });

  it("is never the first listener, which Electron would not hold a shutdown back for", () => {
    // Electron 45's lib/browser/api/power-monitor.ts, reduced to its Linux part.
    const powerMonitor = new EventEmitter();
    let holding = false;
    powerMonitor.once("newListener", () => {
      holding = powerMonitor.listenerCount("shutdown") > 0;
      powerMonitor.on("newListener", (event) => {
        if (event === "shutdown") holding = true;
      });
    });
    quitBeforeShutdown({ app: { quit: vi.fn() }, powerMonitor, platform: "linux" });
    expect(holding).toBe(true);
  });

  it("listens for nothing on Windows and macOS", () => {
    // A listener alone makes Electron hold back the shutdown on some platforms.
    for (const platform of ["win32", "darwin"]) {
      const { powerMonitor, order } = setUp(platform);
      expect(powerMonitor.eventNames()).toEqual([]);
      powerMonitor.emit("shutdown", { preventDefault: vi.fn() });
      expect(order).toEqual([]);
    }
  });
});

describe("quitAfterLogOut (#241)", () => {
  const LIMIT_OFF = "disable-gpu-process-crash-limit";

  function logOutSetUp(platform: string) {
    const switches = new Set<string>();
    const app = Object.assign(new EventEmitter(), {
      quit: vi.fn(),
      commandLine: {
        appendSwitch: (name: string) => switches.add(name),
        removeSwitch: (name: string) => switches.delete(name),
      },
    });
    const hasEnded = quitAfterLogOut({ app, platform });
    const gone = (type: string, reason: string) =>
      app.emit("child-process-gone", {}, { type, reason });
    return { app, switches, gone, hasEnded };
  }

  it("quits once when no graphics process can be started any more", () => {
    const { app, switches, gone, hasEnded } = logOutSetUp("linux");
    gone("GPU", "killed");
    expect(app.quit).not.toHaveBeenCalled();
    expect(hasEnded()).toBe(false);
    expect(switches).toContain(LIMIT_OFF);
    gone("GPU", "launch-failed");
    gone("GPU", "launch-failed");
    expect(app.quit).toHaveBeenCalledTimes(1);
    expect(hasEnded()).toBe(true);
  });

  it("leaves a crashed graphics process to Chromium, limit and all", () => {
    const { app, switches, gone } = logOutSetUp("linux");
    gone("GPU", "crashed");
    expect(switches).not.toContain(LIMIT_OFF);
    expect(app.quit).not.toHaveBeenCalled();
  });

  it("gives the limit back when the graphics process is killed again and again", () => {
    vi.useFakeTimers();
    try {
      const { app, switches, gone } = logOutSetUp("linux");
      // A log-out can end it more than once within a moment.
      gone("GPU", "killed");
      vi.advanceTimersByTime(50);
      gone("GPU", "killed");
      expect(switches).toContain(LIMIT_OFF);
      // One now and then is forgotten, as Chromium does.
      vi.advanceTimersByTime(6 * 60 * 1000);
      gone("GPU", "killed");
      expect(switches).toContain(LIMIT_OFF);
      vi.advanceTimersByTime(3000);
      gone("GPU", "killed");
      expect(switches).not.toContain(LIMIT_OFF);
      expect(app.quit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not quit for another helper process", () => {
    const { app, switches, gone } = logOutSetUp("linux");
    gone("Utility", "launch-failed");
    gone("Utility", "crashed");
    expect(app.quit).not.toHaveBeenCalled();
    expect(switches).toContain(LIMIT_OFF);
  });

  it("changes nothing on Windows and macOS", () => {
    for (const platform of ["win32", "darwin"]) {
      const { app, switches, gone, hasEnded } = logOutSetUp(platform);
      expect(app.eventNames()).toEqual([]);
      expect(switches.size).toBe(0);
      gone("GPU", "launch-failed");
      expect(app.quit).not.toHaveBeenCalled();
      expect(hasEnded()).toBe(false);
    }
  });
});
