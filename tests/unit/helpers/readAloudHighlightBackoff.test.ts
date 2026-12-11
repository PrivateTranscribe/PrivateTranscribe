import { afterEach, describe, expect, it, vi } from "vitest";
const Highlight = require("../../../src/helpers/readAloudHighlight");

/**
 * A sentence the source app does not show cannot be highlighted. The lookup
 * used to run again 50 ms after every reply for as long as the read lasted,
 * paused or not. The first retries stay fast, since the source's text often
 * appears a moment later, then they back off, and a paused read stops looking.
 */

const words =
  'WORDS [{"start":0,"rects":[{"x":10,"y":20,"w":30,"h":20}]},{"start":4,"rects":[{"x":50,"y":20,"w":40,"h":20}]}]';
const state = (status = "playing", start = 0) => ({
  status,
  index: 0,
  sentence: "one two",
  word: { start, end: start + 3 },
});

function harness(reply = "NONE no-hit") {
  const h = new Highlight();
  h.isSupported = true;
  h.anchored = true;
  h.show = vi.fn();
  h.send = vi.fn(async () => reply);
  const locates = () =>
    h.send.mock.calls.filter((call: string[]) => call[0].startsWith("locate ")).length;
  return { h, locates };
}

afterEach(() => vi.useRealTimers());

describe("Read Aloud highlight lookup back-off", () => {
  it("retries fast at first, then backs off while the sentence stays missing", async () => {
    vi.useFakeTimers();
    const { h, locates } = harness();
    await h.onSentence(state());

    await vi.advanceTimersByTimeAsync(250);
    expect(locates()).toBeGreaterThanOrEqual(5);

    await vi.advanceTimersByTimeAsync(10_000);
    // At 50 ms apart this would be about 200 lookups.
    expect(locates()).toBeLessThan(20);
    h.clear();
  });

  it("does not look again on every spoken word once it has backed off", async () => {
    vi.useFakeTimers();
    const { h, locates } = harness();
    await h.onSentence(state());
    await vi.advanceTimersByTimeAsync(2_000);
    const before = locates();

    // Ten word changes in one second, as the player reports them.
    for (let n = 0; n < 10; n++) {
      await h.onSentence(state("playing", n % 2 ? 4 : 0));
      await vi.advanceTimersByTimeAsync(100);
    }

    expect(locates() - before).toBeLessThanOrEqual(2);
    h.clear();
  });

  it("stops looking while the read is paused and looks again on resume", async () => {
    vi.useFakeTimers();
    const { h, locates } = harness();
    await h.onSentence(state());
    await h.onSentence(state("paused"));
    await vi.advanceTimersByTimeAsync(100);
    const paused = locates();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(locates()).toBe(paused);

    await h.onSentence(state("playing", 4));
    expect(locates()).toBe(paused + 1);
    h.clear();
  });

  it("keeps following a found sentence every 50 ms while paused", async () => {
    vi.useFakeTimers();
    const { h } = harness(words);
    await h.onSentence(state());
    await h.onSentence(state("paused"));
    const before = h.send.mock.calls.length;

    await vi.advanceTimersByTimeAsync(500);

    expect(h.send.mock.calls.length - before).toBeGreaterThanOrEqual(8);
    expect(h.send).toHaveBeenLastCalledWith("rects");
    h.clear();
  });

  it("starts fast again for the next sentence", async () => {
    vi.useFakeTimers();
    const { h, locates } = harness();
    await h.onSentence(state());
    await vi.advanceTimersByTimeAsync(5_000);
    const before = locates();

    await h.onSentence({ ...state(), index: 1, sentence: "three four" });
    await vi.advanceTimersByTimeAsync(250);

    expect(locates() - before).toBeGreaterThanOrEqual(5);
    h.clear();
  });
});
