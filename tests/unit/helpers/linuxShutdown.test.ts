import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  quitBeforeShutdown,
  quitWhenGnomeAsks,
  quitAfterLogOut,
  endWithTheScreen,
  finishQuit,
} = require("../../../src/helpers/linuxShutdown");

function setUp(platform: string) {
  const powerMonitor = new EventEmitter();
  const order: string[] = [];
  const app = Object.assign(new EventEmitter(), { quit: () => order.push("quit") });
  quitBeforeShutdown({ app, powerMonitor, platform });
  return { app, powerMonitor, order };
}

describe("quitBeforeShutdown (#241)", () => {
  it("holds the shutdown back on Linux and quits the normal way", () => {
    const { powerMonitor, order } = setUp("linux");
    powerMonitor.emit("shutdown", { preventDefault: () => order.push("hold") });
    expect(order).toEqual(["hold", "quit"]);
  });

  it("does not start a second quit, which would not wait for the engines", () => {
    const { app, powerMonitor, order } = setUp("linux");
    app.emit("before-quit", {});
    powerMonitor.emit("shutdown", { preventDefault: () => order.push("hold") });
    expect(order).toEqual(["hold"]);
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
    const app = Object.assign(new EventEmitter(), { quit: vi.fn() });
    quitBeforeShutdown({ app, powerMonitor, platform: "linux" });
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

describe("quitWhenGnomeAsks (#241)", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function gnomeSetUp({ gnome = true, platform = "linux", endsAtOnce = false } = {}) {
    const calls: { member: string; body: unknown[]; path: string }[] = [];
    const bus = {
      connection: new EventEmitter(),
      signals: new EventEmitter(),
      mangle: (...parts: string[]) => parts.join(" "),
      addMatch: (_rule: string, done: (error: null) => void) => done(null),
      invoke: (
        message: { member: string; body: unknown[]; path: string },
        done: (error: Error | null, value?: string) => void
      ) => {
        if (!gnome) return done(new Error("ServiceUnknown"));
        calls.push(message);
        done(null, "/client7");
        // Two messages in one packet: nothing waiting runs between them.
        if (endsAtOnce && message.member === "RegisterClient") ask("EndSession");
      },
    };
    const ask = (signal: string) =>
      bus.signals.emit(`/client7 org.gnome.SessionManager.ClientPrivate ${signal}`, [0]);
    const app = Object.assign(new EventEmitter(), { quit: vi.fn() });
    const loadDbus = vi.fn(() => ({ sessionBus: () => bus }));
    const ready = quitWhenGnomeAsks({ app, platform, loadDbus });
    const answers = () => calls.filter((call) => call.member === "EndSessionResponse");
    return { app, ready, ask, answers, calls, loadDbus };
  }

  it("agrees when GNOME asks, and quits only when the session ends", async () => {
    const { app, ready, ask, answers } = gnomeSetUp();
    await ready;
    ask("QueryEndSession");
    expect(answers()).toMatchObject([{ path: "/client7", body: [true, ""] }]);
    expect(app.quit).not.toHaveBeenCalled();
    ask("EndSession");
    expect(app.quit).toHaveBeenCalledTimes(1);
    expect(answers()).toHaveLength(1);
  });

  it("hears a session that ends right behind the sign-up", async () => {
    const { app, ready } = gnomeSetUp({ endsAtOnce: true });
    await ready;
    expect(app.quit).toHaveBeenCalledTimes(1);
  });

  it("does not start a second quit when the shutdown was announced first", async () => {
    const { app, ready, ask } = gnomeSetUp();
    await ready;
    app.emit("before-quit", {});
    ask("EndSession");
    expect(app.quit).not.toHaveBeenCalled();
  });

  it("lets GNOME go on when the quit hangs", async () => {
    const { ready, ask, answers } = gnomeSetUp();
    await ready;
    ask("EndSession");
    vi.advanceTimersByTime(5000);
    expect(answers()).toHaveLength(1);
  });

  it("goes on quietly on a desktop without GNOME's session service", async () => {
    const { app, ready } = gnomeSetUp({ gnome: false });
    await expect(ready).resolves.toBeUndefined();
    expect(app.quit).not.toHaveBeenCalled();
  });

  it("never loads the D-Bus library on Windows and macOS", async () => {
    for (const platform of ["win32", "darwin"]) {
      const { ready, loadDbus } = gnomeSetUp({ platform });
      await ready;
      expect(loadDbus).not.toHaveBeenCalled();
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

  describe("when the graphics process itself is lost", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("gives Chromium its limit back at the second crash", () => {
      const { app, switches, gone } = logOutSetUp("linux");
      gone("GPU", "crashed");
      expect(switches).toContain(LIMIT_OFF);
      vi.advanceTimersByTime(100);
      gone("GPU", "crashed");
      expect(switches).not.toContain(LIMIT_OFF);
      expect(app.quit).not.toHaveBeenCalled();
    });

    it("forgets one crash after a while, as Chromium does", () => {
      const { switches, gone } = logOutSetUp("linux");
      gone("GPU", "abnormal-exit");
      vi.advanceTimersByTime(6 * 60 * 1000);
      gone("GPU", "abnormal-exit");
      expect(switches).toContain(LIMIT_OFF);
    });

    it("gives the limit back when it is killed twice and the session goes on", () => {
      const { switches, gone } = logOutSetUp("linux");
      gone("GPU", "killed");
      vi.advanceTimersByTime(3000);
      gone("GPU", "killed");
      vi.advanceTimersByTime(1000);
      expect(switches).not.toContain(LIMIT_OFF);
    });

    it("still quits at a log-out that comes after a crash", () => {
      const { app, switches, gone } = logOutSetUp("linux");
      gone("GPU", "crashed");
      vi.advanceTimersByTime(60 * 1000);
      gone("GPU", "killed");
      gone("GPU", "launch-failed");
      vi.advanceTimersByTime(5000);
      expect(switches).toContain(LIMIT_OFF);
      expect(app.quit).toHaveBeenCalledTimes(1);
    });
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

describe("endWithTheScreen (#241)", () => {
  function screenSetUp(options: Record<string, unknown> = {}) {
    const app = new EventEmitter();
    const order: string[] = [];
    endWithTheScreen({
      app,
      platform: "linux",
      saveSettings: () => order.push("save"),
      children: () => [11, 12],
      kill: (pid: number, signal: string) => order.push(`${signal} ${pid}`),
      ...options,
    });
    return { app, order };
  }

  it("saves the settings, then ends every helper, when only the last event comes", () => {
    const { app, order } = screenSetUp();
    app.emit("quit", {}, 0);
    expect(order).toEqual(["save", "SIGKILL 11", "SIGKILL 12"]);
  });

  it("also does so when the screen goes while a quit is still stopping the engines", () => {
    const { app, order } = screenSetUp();
    app.emit("before-quit", {});
    app.emit("quit", {}, 0);
    expect(order).toContain("SIGKILL 11");
  });

  it("leaves a normal quit alone", () => {
    const { app, order } = screenSetUp();
    app.emit("before-quit", {});
    app.emit("will-quit", {});
    app.emit("quit", {}, 0);
    expect(order).toEqual([]);
  });

  it("ends the other helpers when the settings cannot be saved or one is gone", () => {
    const ended: number[] = [];
    const { app } = screenSetUp({
      saveSettings: () => {
        throw new Error("no session");
      },
      kill: (pid: number) => {
        if (pid === 11) throw new Error("ESRCH");
        ended.push(pid);
      },
    });
    app.emit("quit", {}, 0);
    expect(ended).toEqual([12]);
  });

  it("listens for nothing on Windows and macOS", () => {
    for (const platform of ["win32", "darwin"]) {
      expect(screenSetUp({ platform }).app.eventNames()).toEqual([]);
    }
  });
});

describe("finishQuit (#241)", () => {
  const ended = (options: { sessionHasEnded: boolean; startupDone: boolean; platform: string }) => {
    const app = { quit: vi.fn(), exit: vi.fn() };
    finishQuit({ app, ...options });
    return app.exit.mock.calls.length ? "exit" : app.quit.mock.calls.length && "quit";
  };

  it("closes the windows on a normal quit", () => {
    const normal = { sessionHasEnded: false, startupDone: true };
    expect(ended({ ...normal, platform: "linux" })).toBe("quit");
    expect(ended({ ...normal, platform: "win32" })).toBe("quit");
  });

  it("waits for no window on Linux after a log-out or while the app starts", () => {
    expect(ended({ sessionHasEnded: true, startupDone: true, platform: "linux" })).toBe("exit");
    expect(ended({ sessionHasEnded: false, startupDone: false, platform: "linux" })).toBe("exit");
  });

  it("changes nothing on Windows while the app starts", () => {
    expect(ended({ sessionHasEnded: false, startupDone: false, platform: "win32" })).toBe("quit");
  });
});
