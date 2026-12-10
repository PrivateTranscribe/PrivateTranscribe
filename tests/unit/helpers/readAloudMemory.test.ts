import { describe, expect, it, vi } from "vitest";
import { ReadAloudPlayer } from "../../../src/helpers/readAloudPlayer";

/**
 * Decoded audio is about 5.8 MB a minute. The player used to keep every
 * sentence of a read until the next read started, so a finished hour-long
 * read held hundreds of MB. It now keeps only the sentences around the one
 * playing, and none once the read ends.
 */

function harness({ disableFirstChunk = true } = {}) {
  const started: any[] = [];
  const ctx: any = {
    currentTime: 0,
    state: "running",
    destination: {},
    createBuffer(_channels: number, length: number, sampleRate: number) {
      const data = new Float32Array(length);
      return {
        length,
        sampleRate,
        duration: length / sampleRate,
        copyToChannel(samples: Float32Array, _channel: number, offset = 0) {
          data.set(samples, offset);
        },
        getChannelData() {
          return data;
        },
      };
    },
    createBufferSource() {
      const source: any = {
        connect() {},
        start: vi.fn(() => started.push(source)),
        stop: vi.fn(),
      };
      return source;
    },
  };
  const held: (() => void)[] = [];
  let holdSynths = false;
  const result = {
    pcm: new Float32Array(2000).fill(0.1),
    sampleRate: 1000,
    synthMs: 1,
    wordTimings: [],
  };
  const api = {
    readAloudLoadEngine: async () => ({ loaded: true }),
    readAloudSplit: vi.fn(async (text: string) => text.split(/(?<=\.)\s+/)),
    readAloudSynth: vi.fn(() =>
      holdSynths
        ? new Promise((resolve) => held.push(() => resolve(result)))
        : Promise.resolve(result)
    ),
  };
  const player: any = new ReadAloudPlayer({ api, disableFirstChunk });
  player.getContext = () => ctx;
  const settle = async () => {
    for (let n = 0; n < 5; n++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  // Ends whatever is audible now, the way the audio graph would.
  const endCurrent = async () => {
    const live = [...started].reverse().find((source) => !source._cancelled && !source._ended);
    live._ended = true;
    live.onended?.();
    await settle();
  };
  return {
    player,
    api,
    started,
    settle,
    endCurrent,
    hold: (on: boolean) => {
      holdSynths = on;
    },
    released: () => held.splice(0).forEach((resolve) => resolve()),
  };
}

const TEXT = Array.from({ length: 10 }, (_, i) => `Sentence number ${i}.`).join(" ");
const keys = (map: Map<any, any>) => [...map.keys()].sort((a, b) => a - b);

describe("Read Aloud memory", () => {
  it("keeps only the sentences near the one playing", async () => {
    const h = harness();
    await h.player.speak(TEXT);
    await h.settle();

    for (let i = 0; i < 6; i++) await h.endCurrent();

    expect(h.player.getState().index).toBe(6);
    // Two behind for a skip back, the playing one, and the lookahead.
    expect(keys(h.player.cache)).toEqual([4, 5, 6, 7, 8]);
  });

  it("skips back two sentences without synthesizing them again", async () => {
    const h = harness();
    await h.player.speak(TEXT);
    await h.settle();
    for (let i = 0; i < 4; i++) await h.endCurrent();
    const asked = h.api.readAloudSynth.mock.calls.length;

    h.player.seek(-1);
    await h.settle();
    h.player.seek(-1);
    await h.settle();

    expect(h.player.getState().index).toBe(2);
    expect(h.player.getState().playing).toBe(true);
    expect(h.api.readAloudSynth.mock.calls.length).toBe(asked);
  });

  it("frees all audio when the read finishes", async () => {
    const h = harness();
    await h.player.speak(TEXT);
    await h.settle();

    for (let i = 0; i < 10; i++) await h.endCurrent();

    expect(h.player.getState().status).toBe("finished");
    expect(h.player.cache.size).toBe(0);
    expect(h.player.chunkCache.size).toBe(0);
    expect(h.player.inflight.size).toBe(0);
  });

  it("frees all audio when the read is stopped", async () => {
    const h = harness();
    await h.player.speak(TEXT);
    await h.settle();
    await h.endCurrent();

    h.player.stop();

    expect(h.player.getState().status).toBe("stopped");
    expect(h.player.cache.size).toBe(0);
  });

  it("does not store a synthesis that lands after the read ended", async () => {
    const h = harness();
    await h.player.speak("One. Two. Three.");
    await h.settle();
    h.hold(true);
    await h.endCurrent();
    h.player.stop();

    h.released();
    await h.settle();

    expect(h.player.cache.size).toBe(0);
  });

  it("frees the first sentence's two halves once the read has moved on", async () => {
    const h = harness({ disableFirstChunk: false });
    const first = "The model runs entirely on this machine, so nothing you dictate ever leaves it.";
    await h.player.speak(`${first} ${TEXT}`);
    await h.settle();
    expect(h.player.chunkCache.size).toBe(2);

    for (let i = 0; i < 4; i++) await h.endCurrent();

    expect(h.player.getState().index).toBe(4);
    expect(h.player.chunkCache.size).toBe(0);
    expect(h.player.cache.has(0)).toBe(false);
  });
});
