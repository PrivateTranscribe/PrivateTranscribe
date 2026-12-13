import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const nodeRequire = createRequire(import.meta.url);
const KeyRepeatGuard = nodeRequire("../../../src/helpers/keyRepeatGuard.js");
const { parseXsetRepeatDelay, DEFAULT_REPEAT_DELAY_MS, MARGIN_MS } = KeyRepeatGuard;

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

  it("follows a longer repeat delay", () => {
    const results = fire(held(0, 2000, 900), 900);
    expect(results.filter(Boolean)).toHaveLength(1);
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
