import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { CallSession } = require("../../../src/helpers/callSession");

/**
 * One call with stand-ins for everything outside it: the app's sound, the
 * microphone, the speech detector and the engine. The clock is ours.
 */

let dir: string;
let now: number;

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-call-session-"));
  now = 0;
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const pcm = (ms: number, value = 500) => {
  const buffer = Buffer.alloc(ms * 32);
  for (let i = 0; i < buffer.length; i += 2) buffer.writeInt16LE(value, i);
  return buffer;
};

function setup({ live = true, startsWith = "started" as string | object } = {}) {
  const apps: any[] = [];
  const createAppAudio = () => {
    const app: any = new EventEmitter();
    app.start = vi.fn(() =>
      queueMicrotask(() => {
        if (startsWith === "started") app.emit("started", { pid: 1 });
        else app.emit("failed", startsWith);
      })
    );
    app.stop = vi.fn();
    apps.push(app);
    return app;
  };
  const mic: any = Object.assign(new EventEmitter(), {
    start: vi.fn(),
    stop: vi.fn(),
    restart: vi.fn(),
  });
  const speech: any = Object.assign(new EventEmitter(), {
    start: vi.fn(),
    close: vi.fn(),
    feed: vi.fn(),
    cut: vi.fn(),
    flush: vi.fn(async () => {}),
  });
  const saved: any[] = [];
  const store = {
    addSegment: vi.fn((callId: number, segment: any) => {
      const line = { id: saved.length + 1, callId, text: null, speaker: null, ...segment };
      saved.push(line);
      return line;
    }),
    setText: vi.fn(),
    removeSegment: vi.fn(),
    update: vi.fn(),
  };
  const engine = {
    warm: vi.fn(async () => {}),
    keepsUp: vi.fn(() => true),
    hasOtherModel: () => false,
    transcribe: vi.fn(async () => "ord"),
  };
  let onMic: boolean | null = null;
  const session = new CallSession({
    call: { id: 5, language: "da", status: "recording" },
    dir: path.join(dir, "5"),
    plan: { engine: "whisper", model: "turbo", live },
    target: { pid: 7 },
    store,
    engine,
    createAppAudio,
    createMic: () => mic,
    createSpeech: () => speech,
    isAppOnMic: () => onMic,
    now: () => now,
    logger: { debug() {}, warn() {}, error() {} },
  });
  const done = vi.fn();
  session.on("done", done);
  /** Both sides deliver normal sound for a while, 100 ms at a time. */
  const run = async (ms: number, { them = 500, you = 500 } = {}) => {
    for (let i = 0; i < ms; i += 100) {
      now += 100;
      if (them !== null) apps.at(-1).emit("data", pcm(100, them));
      if (you !== null) mic.emit("data", pcm(100, you));
      await vi.advanceTimersByTimeAsync(100);
    }
  };
  return {
    session,
    apps,
    mic,
    speech,
    store,
    engine,
    saved,
    done,
    run,
    setOnMic: (value: boolean | null) => (onMic = value),
  };
}

// Reading a phrase from disk is real work that fake timers do not move.
const settled = async (check: () => void) => {
  vi.useRealTimers();
  await vi.waitFor(check);
};

describe("recording a call", () => {
  it("keeps the two sides in their own files and saves a phrase with room around it", async () => {
    const call = setup();
    await expect(call.session.start()).resolves.toEqual({ ok: true });
    await call.run(3000, { them: 700, you: 300 });
    call.speech.emit("speech", { track: "them", start: 1000 * 16, end: 2000 * 16 });
    expect(call.saved[0]).toMatchObject({ track: "them", startMs: 700, endMs: 2300 });

    await settled(() => expect(call.store.setText).toHaveBeenCalledWith(1, "ord"));
    await call.session.stop();
    const first = (track: string) =>
      fs.readFileSync(path.join(dir, "5", `${track}.pcm`)).readInt16LE(0);
    expect([first("them"), first("you")]).toEqual([700, 300]);
    expect(call.done).toHaveBeenCalledWith({ status: "done" });
  });

  it("never lets two phrases of one side share sound", async () => {
    const call = setup();
    await call.session.start();
    await call.run(3000);
    call.speech.emit("speech", { track: "them", start: 1000 * 16, end: 2000 * 16 });
    call.speech.emit("speech", { track: "them", start: 2000 * 16, end: 2950 * 16 });
    expect(call.saved[1]).toMatchObject({ startMs: 2300, endMs: 3000 });
    call.session.shutdown();
  });

  it("gives the next phrase its first sound when somebody talks past the limit", async () => {
    const call = setup();
    await call.session.start();
    await call.run(16_000);
    call.speech.emit("speech", { track: "them", start: 0, end: 12_000 * 16, ranOn: true });
    call.speech.emit("speech", { track: "them", start: 12_100 * 16, end: 14_000 * 16 });
    expect(call.saved).toMatchObject([
      { startMs: 0, endMs: 12_050 },
      { startMs: 12_050, endMs: 14_300 },
    ]);
    call.session.shutdown();
  });

  it("leaves out what the user says after the app let go of the microphone", async () => {
    const call = setup();
    call.setOnMic(true);
    await call.session.start();
    await call.run(3000);
    call.setOnMic(false);
    await call.run(1000);
    call.setOnMic(true);
    await call.run(1000);
    call.session.shutdown();
    const you = fs.readFileSync(path.join(dir, "5", "you.pcm"));
    expect([2950, 3050, 3950, 4050].map((ms) => you.readInt16LE(ms * 32))).toEqual([
      500, 0, 0, 500,
    ]);
  });

  it("leaves what the user dictates out of the call, and holds the call's text back", async () => {
    const call = setup();
    await call.session.start();
    await call.run(1000);
    call.session.setDictation({ recording: true, processing: false });
    await call.run(1000);
    call.speech.emit("speech", { track: "them", start: 0, end: 900 * 16 });
    call.session.setDictation({ recording: false, processing: true });
    await call.run(1000);
    expect(call.engine.transcribe).not.toHaveBeenCalled();

    call.session.setDictation({ recording: false, processing: false });
    await settled(() => expect(call.engine.transcribe).toHaveBeenCalledTimes(1));
    call.session.shutdown();

    const you = fs.readFileSync(path.join(dir, "5", "you.pcm"));
    const them = fs.readFileSync(path.join(dir, "5", "them.pcm"));
    const at = (file: Buffer, ms: number) => file.readInt16LE(ms * 32);
    expect([at(you, 950), at(you, 1050), at(you, 1950), at(you, 2250)]).toEqual([500, 0, 0, 0]);
    expect(at(you, 2900)).toBe(500);
    expect([at(them, 1050), at(them, 1950)]).toEqual([500, 500]);
  });

  it("tells the detector when sound is missing", async () => {
    const call = setup();
    await call.session.start();
    await call.run(500);
    now += 3000;
    call.mic.emit("problem", { code: "missing" });
    expect(call.session.getState().micProblem).toBe("missing");
    call.mic.emit("data", pcm(100));
    expect(call.speech.cut).toHaveBeenCalledWith("you");
    expect(call.speech.feed.mock.calls.at(-1)![1]).toBe(3400 * 16);
    expect(call.session.getState().micProblem).toBeNull();
    call.session.shutdown();
  });
});

describe("a call that does not go to plan", () => {
  it("says the app is not running and leaves nothing open", async () => {
    const call = setup({ startsWith: { step: "find", code: "not-running" } });
    await expect(call.session.start()).resolves.toEqual({
      ok: false,
      step: "find",
      code: "not-running",
    });
    expect(call.mic.start).not.toHaveBeenCalled();
    expect(call.speech.close).toHaveBeenCalled();
  });

  it("lets go of everything when the start itself breaks", async () => {
    const call = setup();
    call.mic.start.mockImplementation(() => {
      throw new Error("no window");
    });
    await expect(call.session.start()).resolves.toEqual({
      ok: false,
      step: "start",
      code: "no window",
    });
    expect(call.session.status).toBe("ended");
    expect(call.apps[0].stop).toHaveBeenCalled();
    expect(call.speech.close).toHaveBeenCalled();
  });

  it("comes to an end on a disk where nothing can be saved", async () => {
    const call = setup();
    await call.session.start();
    await call.run(1000);
    call.store.update.mockImplementation(() => {
      throw new Error("database or disk is full");
    });
    call.store.addSegment.mockImplementation(() => {
      throw new Error("database or disk is full");
    });
    call.speech.emit("speech", { track: "them", start: 0, end: 900 * 16 });
    await call.session.stop("disk-full");
    expect(call.done).toHaveBeenCalledWith({ status: "done" });
  });

  it("opens a side again that stopped giving sound", async () => {
    const call = setup();
    await call.session.start();
    await call.run(1000);
    await call.run(8000, { you: null as any });
    expect(call.mic.restart).toHaveBeenCalledTimes(1);
    expect(call.apps).toHaveLength(1);

    for (let i = 0; i < 80; i++) {
      now += 100;
      call.mic.emit("data", pcm(100));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(call.apps).toHaveLength(2);
    expect(call.apps[0].stop).toHaveBeenCalled();
    // Sound the old one still had in its pipe is not written twice.
    const feeds = call.speech.feed.mock.calls.length;
    call.apps[0].emit("data", pcm(100));
    expect(call.speech.feed.mock.calls.length).toBe(feeds);
    call.session.shutdown();
  });

  it("starts the app's sound again when it breaks, and ends the call when it keeps breaking", async () => {
    const call = setup();
    await call.session.start();
    for (let i = 0; i < 3; i++) {
      call.apps.at(-1).emit("failed", { step: "read", code: "0x88890004" });
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(call.apps).toHaveLength(4);
    expect(call.session.status).toBe("recording");
    call.apps.at(-1).emit("failed", { step: "read", code: "0x88890004" });
    await vi.advanceTimersByTimeAsync(10);
    expect(call.store.update).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ endReason: "sound-lost" })
    );
  });

  it("ends when the app closes, and a minute after everybody left", async () => {
    const closed = setup();
    await closed.session.start();
    closed.apps[0].emit("ended", { reason: "app-closed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(closed.done).toHaveBeenCalledWith({ status: "done" });

    const left = setup();
    left.setOnMic(true);
    await left.session.start();
    await left.run(4000);
    left.setOnMic(false);
    // Somebody still talks: the user only switched their own microphone off.
    await left.run(70_000);
    expect(left.session.status).toBe("recording");
    await left.run(66_000, { them: 1 });
    expect(left.store.update).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ endReason: "left-call" })
    );
  });

  it("ends a left call also when music plays on the output it had to copy whole", async () => {
    const call = setup();
    call.setOnMic(true);
    await call.session.start();
    expect(call.session.getState().wholeOutput).toBe(false);
    call.apps[0].emit("whole-output");
    expect(call.session.getState().wholeOutput).toBe(true);
    await call.run(3000);
    call.setOnMic(false);
    await call.run(66_000);
    expect(call.store.update).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ endReason: "left-call" })
    );
  });

  it("ends when nobody on the other side has said a word for half an hour", async () => {
    const call = setup();
    call.setOnMic(true);
    await call.session.start();
    await call.run(2000);
    now += 29 * 60_000;
    await call.run(2000, { them: 1 });
    expect(call.session.status).toBe("recording");
    now += 60_000;
    await call.run(2000, { them: 1 });
    expect(call.store.update).toHaveBeenCalledWith(
      5,
      expect.objectContaining({ endReason: "nobody-spoke" })
    );
  });

  it("never ends a call because it cannot see the microphone", async () => {
    const call = setup();
    await call.session.start();
    await call.run(90_000, { them: 0 });
    expect(call.session.status).toBe("recording");
    expect(call.session.getState().appSilent).toBe(true);
    call.session.shutdown();
  });

  it("keeps the phrases without text when the app is closed in the middle", async () => {
    const call = setup({ live: false });
    await call.session.start();
    await call.run(2000);
    call.speech.emit("speech", { track: "them", start: 0, end: 900 * 16 });
    call.session.shutdown();
    expect(call.engine.transcribe).not.toHaveBeenCalled();
    expect(call.done).toHaveBeenCalledWith({ status: "interrupted" });
  });
});

describe("a PC that is too slow to keep up", () => {
  it("writes the text when the call is over", async () => {
    const call = setup({ live: false });
    await call.session.start();
    await call.run(2000);
    call.speech.emit("speech", { track: "them", start: 0, end: 900 * 16 });
    await vi.advanceTimersByTimeAsync(100);
    expect(call.engine.transcribe).not.toHaveBeenCalled();
    expect(call.session.getState()).toMatchObject({ live: false, waiting: 1 });

    await call.session.stop();
    await settled(() => expect(call.done).toHaveBeenCalledWith({ status: "done" }));
    expect(call.store.setText).toHaveBeenCalledWith(1, "ord");
  });

  it("stops writing during the call when Whisper loses the graphics card", async () => {
    const call = setup();
    await call.session.start();
    await call.run(2000);
    call.engine.keepsUp.mockReturnValue(false);
    call.speech.emit("speech", { track: "them", start: 0, end: 900 * 16 });
    await settled(() => expect(call.session.getState().live).toBe(false));
    call.session.shutdown();
  });
});
