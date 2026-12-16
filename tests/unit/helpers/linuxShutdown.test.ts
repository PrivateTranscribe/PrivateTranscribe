import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { quitBeforeShutdown } = require("../../../src/helpers/linuxShutdown");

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

  it("listens for nothing on Windows and macOS", () => {
    // A listener alone makes Electron hold back the shutdown on some platforms.
    for (const platform of ["win32", "darwin"]) {
      const { powerMonitor, order } = setUp(platform);
      expect(powerMonitor.listenerCount("shutdown")).toBe(0);
      powerMonitor.emit("shutdown", { preventDefault: vi.fn() });
      expect(order).toEqual([]);
    }
  });
});
