import { describe, expect, it, vi } from "vitest";
import { createLevelSignal } from "../../../src/utils/levelSignal.js";

describe("createLevelSignal", () => {
  it("tells its subscribers about a new level and nothing else", () => {
    const signal = createLevelSignal(0);
    const listener = vi.fn();
    signal.subscribe(listener);

    signal.set(0.4);
    signal.set(0.4);
    signal.set(0.1);

    expect(listener).toHaveBeenCalledTimes(2);
    expect(signal.get()).toBe(0.1);
  });

  it("stops calling a listener once it unsubscribes", () => {
    const signal = createLevelSignal(0);
    const listener = vi.fn();
    const unsubscribe = signal.subscribe(listener);
    unsubscribe();
    signal.set(0.5);
    expect(listener).not.toHaveBeenCalled();
  });
});
