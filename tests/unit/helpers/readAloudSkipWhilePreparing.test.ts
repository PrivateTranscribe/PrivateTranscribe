import { describe, expect, it, vi } from "vitest";
import { ReadAloudPlayer } from "../../../src/helpers/readAloudPlayer";

/**
 * A skip pressed while the pill shows "Preparing" has to play the sentence
 * skipped to. Before the fix, seek() took any moment without audio for a
 * pause: it moved the index and left the pending start to give up, so the
 * read sat on "Preparing" until Play was pressed.
 */

type Pending = { text: string; resolve: () => void };

function harness({ disableFirstChunk = true, coldEngine = false } = {}) {
  // A cold engine loads until the test lets it finish, like the first press.
  let finishLoad: () => void = () => {};
  const engineLoaded = coldEngine
    ? new Promise((resolve) => {
        finishLoad = () => resolve({ loaded: true });
      })
    : Promise.resolve({ loaded: true });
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
    readAloudLoadEngine: () => engineLoaded,
    readAloudSplit: () =>
      new Promise<string[]>((resolve) => {
        splits.push({ resolve });
      }),
    // Each synthesis waits until the test lets it finish, like a slow engine.
    readAloudSynth: vi.fn(
      ({ text }: { text: string }) =>
        new Promise((resolve) => {
          synths.push({
            text,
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
  const finishSynths = async () => {
    for (let round = 0; round < 5; round++) {
      await settle();
      while (synths.length) synths.shift()!.resolve();
    }
    await settle();
  };
  return { player, started, api, splits, synths, settle, finishSynths, finishLoad };
}

const SENTENCES = ["First one.", "Second one.", "Third one.", "Fourth one."];

async function startReading(h: ReturnType<typeof harness>, sentences = SENTENCES) {
  const reading = h.player.speak(sentences.join(" "));
  h.splits[h.splits.length - 1].resolve(sentences);
  await h.settle();
  return { reading };
}

describe("Read Aloud skip while a sentence is being prepared", () => {
  it("plays the sentence skipped to when the skip lands during the first synthesis", async () => {
    const h = harness();
    await startReading(h);
    expect(h.player.getState().playing).toBe(false);
    expect(h.started).toHaveLength(0);

    h.player.seek(1);
    await h.finishSynths();

    const state = h.player.getState();
    expect(state.status).toBe("playing");
    expect(state.index).toBe(1);
    expect(h.started).toHaveLength(1);
  });

  it("plays the sentence skipped to when the skip lands during the first sentence's head", async () => {
    const h = harness({ disableFirstChunk: false });
    const longFirst =
      "The model runs entirely on this machine, so nothing you dictate ever leaves it.";
    await startReading(h, [longFirst, ...SENTENCES.slice(1)]);
    expect(h.synths[0].text.length).toBeLessThan(longFirst.length);

    h.player.seek(1);
    await h.finishSynths();

    expect(h.player.getState().status).toBe("playing");
    expect(h.player.getState().index).toBe(1);
  });

  it("plays the first sentence's head on Back during Preparing, without waiting for its tail", async () => {
    const h = harness({ disableFirstChunk: false });
    const longFirst =
      "The model runs entirely on this machine, so nothing you dictate ever leaves it.";
    await startReading(h, [longFirst, ...SENTENCES.slice(1)]);
    const headText = h.synths[0].text;

    h.player.seek(1);
    await h.settle();
    h.player.seek(-1);
    await h.settle();
    // Only the head is ready; the tail and sentence 1 are still in the engine.
    h.synths.find((synth) => synth.text === headText)!.resolve();
    await h.settle();

    expect(h.player.getState().status).toBe("playing");
    expect(h.player.getState().index).toBe(0);
    expect(h.started).toHaveLength(1);
  });

  it("asks the engine again for a sentence Back returns to after fast skips", async () => {
    const h = harness();
    await startReading(h);

    // Forward three times, then Back twice, while the first sentence is made.
    for (const delta of [1, 1, 1, -1, -1]) {
      h.player.seek(delta);
      await h.settle();
    }
    // The engine queue moved sentence 1 behind sentence 3, so Back asks for it
    // again as the sentence now waited on; the queue joins the two requests.
    const asks = h.api.readAloudSynth.mock.calls
      .map(([request]: any[]) => request)
      .filter((request: any) => request.text === SENTENCES[1]);
    expect(asks.map((request: any) => request.priority)).toEqual(["interactive", "interactive"]);
    expect(h.api.readAloudSynth.mock.calls.at(-1)[0].text).toBe(SENTENCES[1]);

    await h.finishSynths();
    expect(h.player.getState().status).toBe("playing");
    expect(h.player.getState().index).toBe(1);
  });

  it("sends a sentence skipped past during the engine load as lookahead", async () => {
    const h = harness({ coldEngine: true });
    await startReading(h);
    for (const delta of [1, 1, 1, -1, -1]) {
      h.player.seek(delta);
      await h.settle();
    }
    const beforeLoad = h.api.readAloudSynth.mock.calls.length;
    h.finishLoad();
    await h.settle();

    // The requests held for the load go out now. Only the sentence Back
    // landed on may outrank lookahead; the others were asked for as
    // "interactive" before the skips and must not supersede it.
    const afterLoad = h.api.readAloudSynth.mock.calls
      .slice(beforeLoad)
      .map(([request]: any[]) => request);
    expect(afterLoad.length).toBeGreaterThan(0);
    for (const request of afterLoad) {
      if (request.text !== SENTENCES[1]) expect(request.priority, request.text).toBe("prefetch");
    }
    const interactive = h.api.readAloudSynth.mock.calls
      .map(([request]: any[]) => request)
      .filter((request: any) => request.priority === "interactive");
    expect(interactive.at(-1).text).toBe(SENTENCES[1]);

    await h.finishSynths();
    expect(h.player.getState().index).toBe(1);
    expect(h.player.getState().status).toBe("playing");
  });

  it("lands on the last sentence after four fast skips and plays it", async () => {
    const h = harness();
    await startReading(h);

    for (let n = 0; n < 4; n++) h.player.seek(1);
    await h.finishSynths();

    const state = h.player.getState();
    expect(state.status).toBe("playing");
    expect(state.index).toBe(3);
    expect(h.started).toHaveLength(1);
  });

  it("plays on when a skip lands while the next sentence is still being made", async () => {
    const h = harness();
    await startReading(h);
    // Sentence 0 plays; the prefetched sentences are still in the engine.
    h.synths.shift()!.resolve();
    await h.settle();
    expect(h.player.getState().status).toBe("playing");
    h.started[0].onended();
    await h.settle();
    expect(h.player.getState().playing).toBe(false);

    h.player.seek(1);
    await h.finishSynths();

    expect(h.player.getState().status).toBe("playing");
    expect(h.player.getState().index).toBe(2);
  });

  it("still starts no audio when skipping while paused", async () => {
    const h = harness();
    await startReading(h);
    await h.finishSynths();
    h.player.pause();
    const before = h.started.length;

    h.player.seek(1);
    await h.finishSynths();

    expect(h.player.getState().status).toBe("paused");
    expect(h.player.getState().index).toBe(1);
    expect(h.started).toHaveLength(before);
  });

  it("ignores a skip while a new text is being split, and reads the new text from its start", async () => {
    const h = harness();
    await startReading(h);
    await h.finishSynths();
    const asked = h.api.readAloudSynth.mock.calls.length;

    const reading = h.player.speak("New text. More new text.");
    h.player.seek(1);
    await h.settle();
    // Nothing from the previous text may be synthesized into the new read.
    expect(h.api.readAloudSynth.mock.calls.length).toBe(asked);

    h.splits[h.splits.length - 1].resolve(["New text.", "More new text."]);
    await h.finishSynths();
    await reading;

    const state = h.player.getState();
    expect(state.status).toBe("playing");
    expect(state.index).toBe(0);
    expect(state.currentSentence).toBe("New text.");
  });

  it("stays stopped when a skip follows Stop during preparation", async () => {
    const h = harness();
    await startReading(h);
    h.player.stop();

    h.player.seek(1);
    await h.finishSynths();

    expect(h.player.getState().status).not.toBe("playing");
    expect(h.started).toHaveLength(0);
  });
});
