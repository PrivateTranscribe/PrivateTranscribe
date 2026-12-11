import { describe, expect, it, vi } from "vitest";
import { ReadAloudPlayer } from "../../../src/helpers/readAloudPlayer";

/**
 * speak() first asks the main process to split the text into sentences. That
 * takes a moment on the first read of a session. A Stop, or a newer read,
 * that arrives in that moment has to win: the older read must not start
 * playing once its sentences come back.
 */

type Split = { text: string; resolve: (sentences: string[]) => void };

function harness() {
  const sources: any[] = [];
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
      const source = { connect() {}, start: vi.fn(), stop: vi.fn() };
      sources.push(source);
      return source;
    },
  };
  const splits: Split[] = [];
  const api = {
    readAloudLoadEngine: async () => ({ loaded: true }),
    readAloudSplit: (text: string) =>
      new Promise<string[]>((resolve) => {
        splits.push({ text, resolve });
      }),
    readAloudSynth: vi.fn(async () => ({
      pcm: new Float32Array(2000).fill(0.1),
      sampleRate: 1000,
      synthMs: 1,
      wordTimings: [],
    })),
  };
  const player: any = new ReadAloudPlayer({ api });
  player.getContext = () => ctx;
  return { player, sources, api, splits };
}

describe("Read Aloud while the text is still being prepared", () => {
  it("stays stopped when Stop is pressed before the sentences come back", async () => {
    const { player, sources, api, splits } = harness();

    const reading = player.speak("First text.");
    expect(player.getState().status).toBe("splitting");
    player.stop();

    splits[0].resolve(["First text."]);
    await reading;

    expect(player.getState().status).toBe("stopped");
    expect(api.readAloudSynth).not.toHaveBeenCalled();
    expect(sources).toHaveLength(0);
  });

  it("reads the newest text when an older one finishes preparing last", async () => {
    const { player, api, splits } = harness();

    const older = player.speak("Older text.");
    const newer = player.speak("Newer text.");

    splits[1].resolve(["Newer text."]);
    await newer;
    splits[0].resolve(["Older text."]);
    await older;

    expect(player.sentences).toEqual(["Newer text."]);
    expect(player.getState().status).toBe("playing");
    const spoken = api.readAloudSynth.mock.calls.map((call: any[]) => JSON.stringify(call[0]));
    expect(spoken.some((request: string) => request.includes("Older"))).toBe(false);
  });

  it("keeps the new read when play/pause is pressed on the previous text meanwhile", async () => {
    const { player, splits } = harness();
    const previous = player.speak("Previous text.");
    splits[0].resolve(["Previous text."]);
    await previous;

    const reading = player.speak("New text.");
    player.toggle();
    splits[1].resolve(["New text."]);
    await reading;

    expect(player.sentences).toEqual(["New text."]);
    expect(player.getState().status).toBe("playing");
  });

  it("still reads a text nobody interrupted", async () => {
    const { player, sources, splits } = harness();

    const reading = player.speak("Only text.");
    splits[0].resolve(["Only text."]);
    await reading;

    expect(player.getState().status).toBe("playing");
    expect(sources.length).toBeGreaterThan(0);
  });
});
