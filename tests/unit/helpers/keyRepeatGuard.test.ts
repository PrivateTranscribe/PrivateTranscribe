import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const nodeRequire = createRequire(import.meta.url);
const KeyRepeatGuard = nodeRequire("../../../src/helpers/keyRepeatGuard.js");
const { parseXsetRepeatDelay, takesKeysFromX11, DEFAULT_REPEAT_DELAY_MS, MARGIN_MS } =
  KeyRepeatGuard;

/** Fires at the given times (ms) through one guard; returns which counted. */
function fire(times: number[], repeatDelayMs = 500) {
  let clock = 0;
  const guard = new KeyRepeatGuard({ repeatDelayMs, now: () => clock });
  return times.map((at) => {
    clock = at;
    return guard.accept();
  });
}

/** A key held from `start` for `heldMs`, as X11 fires it: press, then repeats. */
function held(start: number, heldMs: number, delay = 500, interval = 30) {
  const times = [start];
  for (let at = start + delay; at < start + heldMs; at += interval) times.push(at);
  return times;
}

describe("KeyRepeatGuard", () => {
  // The 12 December audit: a 1.5 s press in Tap mode made four recordings.
  it("counts a 1.5 second press once", () => {
    const results = fire(held(0, 1500));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results[0]).toBe(true);
  });

  it("counts the next press after the key was let go", () => {
    const presses = [...held(0, 1500), ...held(4000, 200)];
    expect(fire(presses).filter(Boolean)).toHaveLength(2);
  });

  it("counts two ordinary taps a few seconds apart", () => {
    expect(fire([0, 3000])).toEqual([true, true]);
  });

  it("drops a second tap inside the repeat delay", () => {
    expect(fire([0, 500 + MARGIN_MS - 10])).toEqual([true, false]);
    expect(fire([0, 500 + MARGIN_MS + 10])).toEqual([true, true]);
  });

  // A dropped tap must not push the window on, or quick taps would keep
  // being lost one after another.
  it("counts a tap after a dropped one once the repeat delay has passed", () => {
    expect(fire([0, 550, 1100])).toEqual([true, false, true]);
  });

  it("follows a longer repeat delay", () => {
    const results = fire(held(0, 2000, 900), 900);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  // Ubuntu 26.04, 15 December: with the delay raised to 1000 ms while the app
  // ran, the first repeat of a held key stopped the recording it had started.
  it("follows a repeat delay that was raised while the app runs", async () => {
    let clock = 0;
    let desktopDelay = 500;
    const guard = new KeyRepeatGuard({
      now: () => clock,
      readDelay: () => Promise.resolve(desktopDelay),
    });
    guard.refreshRepeatDelay();
    const press = async (times: number[]) => {
      const counted: boolean[] = [];
      for (const at of times) {
        clock = at;
        counted.push(guard.accept());
        await Promise.resolve();
      }
      return counted.filter(Boolean).length;
    };
    expect(await press(held(0, 3000, 500))).toBe(1);
    desktopDelay = 1000;
    expect(await press(held(10_000, 3000, 1000))).toBe(1);
  });

  it("keeps the last known delay when a read fails", async () => {
    let clock = 0;
    const guard = new KeyRepeatGuard({
      repeatDelayMs: 1000,
      now: () => clock,
      readDelay: () => Promise.resolve(null),
    });
    expect(guard.accept()).toBe(true);
    await Promise.resolve();
    clock = 1000;
    expect(guard.accept()).toBe(false);
  });
});

describe("parseXsetRepeatDelay", () => {
  it("reads the delay from xset q", () => {
    const output = [
      "Keyboard Control:",
      "  auto repeat:  on    key click percent:  0    LED mask:  00000000",
      "  auto repeat delay:  500    repeat rate:  33",
    ].join("\n");
    expect(parseXsetRepeatDelay(output)).toBe(500);
  });

  it("gives null for output without a delay", () => {
    expect(parseXsetRepeatDelay("")).toBeNull();
    expect(parseXsetRepeatDelay("unable to open display")).toBeNull();
  });

  it("falls back to the Xorg default", () => {
    expect(DEFAULT_REPEAT_DELAY_MS).toBe(660);
  });
});

describe("takesKeysFromX11", () => {
  const wayland = { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" };

  it("is true for an X11 session", () => {
    expect(takesKeysFromX11({ platform: "linux", env: { XDG_SESSION_TYPE: "x11" } })).toBe(true);
  });

  it("is false for native Wayland, whose portal shortcut does not repeat", () => {
    expect(takesKeysFromX11({ platform: "linux", env: wayland })).toBe(false);
    expect(takesKeysFromX11({ platform: "linux", env: wayland, ozonePlatform: "x11" })).toBe(true);
  });

  it("is false off Linux", () => {
    expect(takesKeysFromX11({ platform: "win32", env: {} })).toBe(false);
  });
});
