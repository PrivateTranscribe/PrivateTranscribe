import { describe, expect, it, vi } from "vitest";
import { ReadAloudPlayer } from "../../../src/helpers/readAloudPlayer";

/**
 * Jobs that finish after the read moved on. A synth from before a Stop must
 * not clear the slot of the newer synth for the same sentence, or the next
 * press starts that sentence a second time. A first-sentence tail that fails
 * on resume must show an error, not leave the pill on "Preparing".
 */

type Pending = { text: string; resolve: () => void; reject: (err: Error) => void };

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
  const splits: { resolve: (sentences: string[]) => void }[] = [];
  const synths: Pending[] = [];
  const api = {
    readAloudLoadEngine: async () => ({ loaded: true }),
    readAloudSplit: () =>
      new Promise<string[]>((resolve) => {
        splits.push({ resolve });
      }),
    readAloudSynth: vi.fn(
      ({ text }: { text: string }) =>
        new Promise((resolve, reject) => {
          synths.push({
            text,
            reject,
            resolve: () =>
              resolve({
                pcm: new Float32Array(2000).fill(0.1),
                sampleRate: 1000,
                synthMs: 1,
                wordTimings: [],
              }),
          });
        })
    ),
  };
  const player: any = new ReadAloudPlayer({ api, disableFirstChunk });
  player.getContext = () => ctx;
  const settle = async () => {
    for (let n = 0; n < 5; n++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const read = async (sentences: string[]) => {
    // Not awaited: speak() settles only when the read ends.
    player.speak(sentences.join(" "));
    splits[splits.length - 1].resolve(sentences);
    await settle();
  };
  const take = (text: string) => {
    const index = synths.findIndex((synth) => synth.text === text);
    expect(index).toBeGreaterThanOrEqual(0);
    return synths.splice(index, 1)[0];
  };
  return { player, started, api, synths, settle, read, take };
}

describe("Read Aloud jobs that finish after the read moved on", () => {
  it("does not synthesize a sentence twice when an old synth finishes after Stop", async () => {
    const h = harness();
    await h.read(["Old first.", "Old second."]);
    h.player.stop();
    await h.read(["New first.", "New second."]);

    // The synth of the stopped read lands now, while the new one is in flight.
    h.take("Old first.").resolve();
    await h.settle();
    // Back while "New first." is still being prepared asks for it again.
    h.player.seek(-1);
    await h.settle();

    const newFirst = h.api.readAloudSynth.mock.calls.filter(
      ([request]: any[]) => request.text === "New first."
    );
    expect(newFirst).toHaveLength(1);
  });

  it("shows an error when the first sentence's tail fails on resume", async () => {
    const h = harness({ disableFirstChunk: false });
    const longFirst =
      "The model runs entirely on this machine, so nothing you dictate ever leaves it.";
    await h.read([longFirst, "Second one."]);
    const headText = h.synths[0].text;
    h.take(headText).resolve();
    await h.settle();
    expect(h.player.getState().status).toBe("playing");

    h.player.pause();
    const tailText = h.synths.find((synth) => synth.text !== "Second one.")!.text;
    h.take(tailText).reject(new Error("engine crashed"));
    await h.settle();

    h.player.resume();
    await h.settle();
    h.take(tailText).reject(new Error("engine crashed"));
    await h.settle();

    expect(h.player.getState().status).toBe("error");
    expect(h.player.getState().error).toContain("engine crashed");
  });
});
