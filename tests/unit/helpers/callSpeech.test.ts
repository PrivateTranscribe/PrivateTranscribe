import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const { CallSpeech } = require("../../../src/helpers/callSpeech");
const { createHost } = require("../../../src/helpers/callSpeechHost");

const logger = { warn() {}, debug() {} };

/** A detector where a phrase is every window since the last flush. */
function fakeDetector() {
  let heard = 0;
  let open = 0;
  const ready: Array<{ start: number; samples: Float32Array }> = [];
  return {
    acceptWaveform(samples: Float32Array) {
      heard += samples.length;
    },
    flush() {
      if (heard > open) ready.push({ start: open, samples: new Float32Array(heard - open) });
      open = heard;
    },
    isEmpty: () => ready.length === 0,
    front: () => ready[0],
    pop: () => ready.shift(),
  };
}

const pcm = (samples: number) => new Uint8Array(samples * 2);

describe("the speech detector process", () => {
  function host() {
    const sent: any[] = [];
    const handle = createHost({
      send: (message: any) => sent.push(message),
      loadDetector: () => fakeDetector,
    });
    handle({ op: "open", modelPath: "silero.onnx" });
    return { handle, sent };
  }

  it("says where in the call a phrase was, also when its first sound is late in it", () => {
    const { handle, sent } = host();
    handle({ op: "audio", track: "them", at: 160_000, pcm: pcm(1000) });
    handle({ op: "audio", track: "them", at: 161_000, pcm: pcm(1072) });
    handle({ op: "flush", id: 1 });
    expect(sent).toEqual([
      { event: "ready" },
      { event: "speech", track: "them", start: 160_000, end: 160_000 + 2048, ranOn: false },
      { event: "flushed", id: 1 },
    ]);
  });

  it("turns a quiet side up for the detector, and leaves a normal one alone", () => {
    const heard: number[] = [];
    const handle = createHost({
      send() {},
      loadDetector: () => () => ({
        ...fakeDetector(),
        acceptWaveform: (samples: Float32Array) => heard.push(Math.max(...samples)),
      }),
    });
    const level = (value: number) => new Uint8Array(new Int16Array(512).fill(value).buffer);
    handle({ op: "open", modelPath: "silero.onnx" });
    handle({ op: "audio", track: "them", at: 0, pcm: level(328) });
    handle({ op: "audio", track: "them", at: 512, pcm: level(16_384) });
    handle({ op: "audio", track: "you", at: 0, pcm: level(1) });
    expect(heard[0]).toBeCloseTo(0.1, 3);
    expect(heard[1]).toBeCloseTo(0.5, 3);
    // Silence stays silence.
    expect(heard[2]).toBeLessThan(0.001);
  });

  it("ends a phrase where sound is missing and keeps the two sides apart", () => {
    const { handle, sent } = host();
    handle({ op: "audio", track: "you", at: 0, pcm: pcm(512) });
    handle({ op: "audio", track: "them", at: 0, pcm: pcm(512) });
    handle({ op: "cut", track: "you" });
    handle({ op: "audio", track: "you", at: 48_000, pcm: pcm(512) });
    handle({ op: "flush", id: 2 });
    expect(sent.filter((message) => message.event === "speech")).toEqual([
      { event: "speech", track: "you", start: 0, end: 512, ranOn: false },
      { event: "speech", track: "them", start: 0, end: 512, ranOn: false },
      { event: "speech", track: "you", start: 48_000, end: 48_512, ranOn: false },
    ]);
  });

  it("says when somebody talked past the limit", () => {
    const { handle, sent } = host();
    handle({ op: "audio", track: "them", at: 0, pcm: pcm(12 * 16_000) });
    handle({ op: "flush", id: 3 });
    expect(sent[1]).toMatchObject({ event: "speech", ranOn: true });
  });

  it("reports a detector that throws", () => {
    const sent: any[] = [];
    const handle = createHost({
      send: (message: any) => sent.push(message),
      loadDetector: () => {
        throw new Error("integrity");
      },
    });
    handle({ op: "open", modelPath: "bad.onnx" });
    expect(sent).toEqual([{ event: "broken", message: "integrity" }]);
  });
});

class FakeProcess extends EventEmitter {
  messages: any[] = [];
  kill = vi.fn();
  postMessage(message: any) {
    this.messages.push(message);
  }
}

describe("the detector's client", () => {
  function client() {
    const processes: FakeProcess[] = [];
    const speech = new CallSpeech({
      modelPath: "silero.onnx",
      logger,
      createProcess: () => {
        processes.push(new FakeProcess());
        return processes.at(-1);
      },
    });
    return { speech, processes };
  }

  it("starts a new process after a crash, and lets go of a flush that was waiting", async () => {
    const { speech, processes } = client();
    speech.start();
    const flushed = speech.flush();
    processes[0].emit("exit", 1);
    await flushed;

    expect(processes).toHaveLength(2);
    speech.feed("you", 99, Buffer.from([1, 2]));
    expect(processes[1].messages.map((message) => message.op)).toEqual(["open", "audio"]);
    expect(processes[1].messages[1].at).toBe(99);

    const phrases: any[] = [];
    speech.on("speech", (phrase: any) => phrases.push(phrase));
    processes[0].emit("message", { event: "speech", track: "you", start: 0, end: 1 });
    processes[1].emit("message", { event: "speech", track: "you", start: 5, end: 9 });
    expect(phrases).toEqual([{ track: "you", start: 5, end: 9 }]);
  });

  it("gives up on one that keeps crashing, and says so once", () => {
    const { speech, processes } = client();
    const broken = vi.fn();
    speech.on("broken", broken);
    speech.start();
    for (let i = 0; i < 4; i++) processes[i].emit("exit", 1);
    expect(processes).toHaveLength(4);
    expect(broken).toHaveBeenCalledTimes(1);
  });

  it("does not come back after it was closed", () => {
    const { speech, processes } = client();
    speech.start();
    speech.close();
    processes[0].emit("exit", 0);
    expect(processes).toHaveLength(1);
    expect(processes[0].kill).toHaveBeenCalled();
  });
});
