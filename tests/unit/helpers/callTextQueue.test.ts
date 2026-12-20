import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { CallTextQueue } = require("../../../src/helpers/callTextQueue");
const { WHISPER_BUSY_WITH_FILE } = require("../../../src/helpers/whisperServer");

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-call-queue-"));
  fs.writeFileSync(path.join(dir, "them.pcm"), Buffer.alloc(16 * 2 * 10_000, 1));
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function queueWith(
  transcribe: (pcm: Buffer) => Promise<string>,
  { retryMs = 1, restMs = 1, hasOtherModel = () => false } = {}
) {
  const store = { setText: vi.fn(), removeSegment: vi.fn() };
  const queue = new CallTextQueue({
    store,
    engine: { transcribe, hasOtherModel },
    plan: { engine: "whisper", model: "turbo" },
    language: "da",
    fileOf: (track: string) => path.join(dir, `${track}.pcm`),
    logger: { warn() {} },
    retryMs,
    restMs,
  });
  const idle = () => new Promise<void>((resolve) => queue.once("idle", () => resolve()));
  return { queue, store, idle };
}

const line = (id: number, startMs = id * 1000) => ({
  id,
  callId: 1,
  track: "them",
  startMs,
  endMs: startMs + 500,
  speaker: null,
});

describe("writing a call's phrases", () => {
  it("writes one at a time, in order, from the right part of the sound", async () => {
    let running = 0;
    const sizes: number[] = [];
    const { queue, store, idle } = queueWith(async (pcm) => {
      expect(++running).toBe(1);
      sizes.push(pcm.length);
      await Promise.resolve();
      running -= 1;
      return `text ${sizes.length}`;
    });
    const texts: any[] = [];
    queue.on("text", (written: any) => texts.push(written));
    queue.add(line(1));
    queue.add(line(2));
    await idle();
    expect(sizes).toEqual([500 * 32, 500 * 32]);
    expect(store.setText.mock.calls).toEqual([
      [1, "text 1"],
      [2, "text 2"],
    ]);
    expect(texts[0]).toMatchObject({ id: 1, callId: 1, track: "them", text: "text 1" });
  });

  it("removes a phrase that held no words", async () => {
    const { queue, store, idle } = queueWith(async () => "");
    queue.add(line(1));
    await idle();
    expect(store.removeSegment).toHaveBeenCalledWith(1);
    expect(store.setText).not.toHaveBeenCalled();
  });

  it("sends nothing to the engine while a dictation needs it", async () => {
    const transcribe = vi.fn(async () => "ord");
    const { queue, idle } = queueWith(transcribe);
    queue.hold(true);
    queue.add(line(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(transcribe).not.toHaveBeenCalled();
    expect(queue.oldestStartMs).toBe(1000);

    const done = idle();
    queue.hold(false);
    await done;
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(queue.oldestStartMs).toBeNull();
  });

  it("tries a phrase again when the engine fails, then keeps it for later and goes on", async () => {
    const transcribe = vi.fn(async () => "ord");
    transcribe.mockRejectedValueOnce(new Error("restarting"));
    const once = queueWith(transcribe);
    once.queue.add(line(1));
    await once.idle();
    expect(once.store.setText).toHaveBeenCalledWith(1, "ord");
    expect(once.queue.failed).toBe(0);

    let calls = 0;
    const broken = queueWith(async () => {
      if (++calls <= 3) throw new Error("crash");
      return "ord";
    });
    broken.queue.add(line(1));
    broken.queue.add(line(2));
    await broken.idle();
    expect(broken.queue.failed).toBe(1);
    expect(broken.store.setText.mock.calls).toEqual([[2, "ord"]]);
    expect(broken.store.removeSegment).not.toHaveBeenCalled();
  });

  it("waits for a file that keeps the engine busy, however long it takes", async () => {
    let calls = 0;
    const { queue, store, idle } = queueWith(async () => {
      if (++calls <= 10) throw Object.assign(new Error("busy"), { code: WHISPER_BUSY_WITH_FILE });
      return "ord";
    });
    queue.add(line(1));
    await idle();
    expect(store.setText).toHaveBeenCalledWith(1, "ord");
    expect(queue.failed).toBe(0);
  });

  it("sends a phrase again that a dictation broke off, however often that happens", async () => {
    let calls = 0;
    const { queue, store, idle } = queueWith(async () => {
      if (++calls > 5) return "ord";
      queue.hold(true);
      setTimeout(() => queue.hold(false), 1);
      throw new Error("server gone");
    });
    queue.add(line(1));
    await idle();
    expect(store.setText).toHaveBeenCalledWith(1, "ord");
    expect(queue.failed).toBe(0);
  });

  it("leaves Whisper to dictation for a while when the two use different models", async () => {
    const transcribe = vi.fn(async () => "ord");
    const { queue, idle } = queueWith(transcribe, { restMs: 40, hasOtherModel: () => true });
    queue.hold(true);
    queue.add(line(1));
    queue.hold(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Another dictation: the wait starts again when that one is over.
    queue.hold(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(transcribe).not.toHaveBeenCalled();
    const done = idle();
    queue.hold(false);
    await done;
    expect(transcribe).toHaveBeenCalledTimes(1);
  });

  it("leaves an engine that failed alone for a while, also when more is said meanwhile", async () => {
    const transcribe = vi.fn(async () => {
      throw new Error("restarting");
    });
    const { queue } = queueWith(transcribe, { retryMs: 5000 });
    for (let id = 1; id <= 5; id++) {
      queue.add(line(id));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(queue.failed).toBe(0);
    queue.close();
  });

  it("goes on when a line cannot be saved", async () => {
    const { queue, store, idle } = queueWith(async () => "ord");
    store.setText.mockImplementation((id: number) => {
      if (id === 1) throw new Error("database or disk is full");
    });
    const written = vi.fn();
    queue.on("text", written);
    queue.add(line(1));
    queue.add(line(2));
    await idle();
    expect(queue.failed).toBe(1);
    expect(written.mock.calls.map(([saved]) => saved.id)).toEqual([2]);
  });

  it("is not done before it was given anything to write", () => {
    const { queue } = queueWith(async () => "ord");
    const idle = vi.fn();
    queue.on("idle", idle);
    queue.hold(false);
    queue.waitForEnd(false);
    expect(idle).not.toHaveBeenCalled();
  });

  it("writes nothing after it was closed", async () => {
    let finish: ((text: string) => void) | null = null;
    const { queue, store } = queueWith(() => new Promise((resolve) => (finish = resolve)));
    const idle = vi.fn();
    queue.on("idle", idle);
    queue.add(line(1));
    await vi.waitFor(() => expect(finish).not.toBeNull());
    queue.close();
    finish!("for sent");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.setText).not.toHaveBeenCalled();
    expect(idle).not.toHaveBeenCalled();
  });
});
