import { describe, expect, test, vi } from "vitest";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  hasLinuxTrayHost,
  waitForLinuxTrayHost,
  WATCHER_NAME,
} = require("../../../src/helpers/linuxTrayHost");

/**
 * On Linux `new Tray()` succeeds even when no tray host runs, and the icon
 * never appears. Hiding the Control Panel then leaves the app unreachable
 * (#183), so the app asks the session bus whether a host owns the watcher name.
 */
const reply = (stdout: string, status = 0) => vi.fn(() => ({ status, stdout, error: undefined }));

describe("Linux tray host", () => {
  test("a running host owns the StatusNotifierWatcher name", () => {
    const run = reply("method return time=1.0 sender=org.freedesktop.DBus\n   boolean true\n");
    expect(hasLinuxTrayHost({ run })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe("dbus-send");
    expect(run.mock.calls[0][1]).toContain(`string:${WATCHER_NAME}`);
  });

  test("no host when nobody owns the name", () => {
    expect(hasLinuxTrayHost({ run: reply("method return\n   boolean false\n") })).toBe(false);
  });

  test("no host when dbus-send fails, is missing or throws", () => {
    expect(hasLinuxTrayHost({ run: reply("", 1) })).toBe(false);
    expect(
      hasLinuxTrayHost({
        run: vi.fn(() => ({ status: null, stdout: "", error: new Error("ENOENT") })),
      })
    ).toBe(false);
    expect(
      hasLinuxTrayHost({
        run: vi.fn(() => {
          throw new Error("boom");
        }),
      })
    ).toBe(false);
  });

  describe("waiting for a host at login", () => {
    // A fake clock: sleep moves it forward, so no test waits for real.
    const clock = () => {
      let t = 0;
      return { now: () => t, sleep: async (ms: number) => void (t += ms) };
    };

    test("a host that comes up after the app starts is found", async () => {
      const c = clock();
      const check = vi.fn(() => c.now() >= 750);
      await expect(waitForLinuxTrayHost({ check, ...c })).resolves.toBe(true);
      expect(c.now()).toBe(750);
    });

    test("a host already there is found at once", async () => {
      const c = clock();
      const check = vi.fn(() => true);
      await expect(waitForLinuxTrayHost({ check, ...c })).resolves.toBe(true);
      expect(check).toHaveBeenCalledTimes(1);
    });

    test("gives up when no host comes within the wait", async () => {
      const c = clock();
      const check = vi.fn(() => false);
      await expect(waitForLinuxTrayHost({ check, timeoutMs: 5000, ...c })).resolves.toBe(false);
      expect(c.now()).toBe(5000);
      expect(check).toHaveBeenCalledTimes(21);
    });
  });
});
