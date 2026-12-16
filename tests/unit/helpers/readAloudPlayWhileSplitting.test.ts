import { describe, expect, it, vi } from "vitest";
import { ReadAloudPlayer } from "../../../src/helpers/readAloudPlayer";

/**
 * While a new text is being split, the sentences on hand are still the
 * previous text's. Play/Pause or Resume pressed in that moment must not start
 * the previous text again, and must not leave its audio in the new read's
 * cache. The new read starts on its own once its sentences arrive.
 */

function harness() {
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
  const splits: ((sentences: string[]) => void)[] = [];
  const api = {
    readAloudLoadEngine: async () => ({ loaded: true }),
    readAloudSplit: vi.fn(
      () =>
        new Promise<string[]>((resolve) => {
          splits.push(resolve);
        })
    ),
    readAloudSynth: vi.fn(async ({ text }: { text: string }) => ({
      // A different length per text, so the test can tell whose audio plays.
      pcm: new Float32Array(1000 + text.length).fill(0.1),
      sampleRate: 1000,
      synthMs: 1,
      wordTimings: [],
    })),
  };
  const player: any = new ReadAloudPlayer({ api, disableFirstChunk: true });
  player.getContext = () => ctx;
  const settle = async () => {
    for (let n = 0; n < 5; n++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const synthesized = () => api.readAloudSynth.mock.calls.map((call: any[]) => call[0].text);
  return { player, started, splits, settle, synthesized };
}

const OLD = ["Old one.", "Old two.", "Old three."];
const NEW = ["New one.", "New two.", "New three."];

async function readOldThenStartNew(h: ReturnType<typeof harness>, pauseOld: boolean) {
  const first = h.player.speak(OLD.join(" "));
  h.splits[0](OLD);
  await first;
  await h.settle();
  h.started.at(-1).onended();
  await h.settle();
  expect(h.player.getState().index).toBe(1);
  if (pauseOld) h.player.pause();
  const asked = h.synthesized().length;
  const second = h.player.speak(NEW.join(" "));
  return { second, asked };
}

describe("Read Aloud play and resume while a new text is being split", () => {
  it.each(["toggle", "resume"])(
    "%s during the split starts nothing from the previous text",
    async (op) => {
      const h = harness();
      const { second, asked } = await readOldThenStartNew(h, op === "resume");
      const sourcesBefore = h.started.length;

      h.player[op]();
      await h.settle();

      expect(h.synthesized().slice(asked)).toEqual([]);
      expect(h.started.length).toBe(sourcesBefore);
      expect(h.player.getState().status).toBe("splitting");

      h.splits[1](NEW);
      await second;
      await h.settle();

      expect(
        h
          .synthesized()
          .slice(asked)
          .every((text: string) => NEW.includes(text))
      ).toBe(true);
      expect(h.player.getState().status).toBe("playing");
      expect(h.player.getState().index).toBe(0);
      expect(h.player.getState().currentSentence).toBe("New one.");
    }
  );

  it("still plays and pauses the current read once its sentences are in", async () => {
    const h = harness();
    const reading = h.player.speak(NEW.join(" "));
    h.splits[0](NEW);
    await reading;
    await h.settle();

    h.player.toggle();
    expect(h.player.getState().status).toBe("paused");
    h.player.toggle();
    await h.settle();
    expect(h.player.getState().status).toBe("playing");
    h.player.pause();
    h.player.resume();
    await h.settle();
    expect(h.player.getState().status).toBe("playing");
  });
});
