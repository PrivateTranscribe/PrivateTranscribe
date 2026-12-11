import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import os from "node:os";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * KokoroClient schedules every engine call into one utility process. These
 * tests drive the scheduler through a stand-in child that records what it is
 * asked to do and answers only when told to, so each rule in the queue
 * (interactive first, the prefetch hold, stale epochs, timeouts, exits) is
 * checked against the order the child actually received the work.
 */

class FakeChild extends EventEmitter {
  pid: number;
  posted: Array<{ id: number; op: string; args: any }> = [];
  kill = vi.fn();
  constructor(pid: number) {
    super();
    this.pid = pid;
  }
  postMessage(msg: { id: number; op: string; args: any }) {
    this.posted.push(msg);
  }
  /** Answer the newest request this child was sent. */
  reply(result: unknown, ok = true) {
    const last = this.posted[this.posted.length - 1];
    this.emit(
      "message",
      ok
        ? { id: last.id, ok: true, result }
        : { id: last.id, ok: false, error: result as { code?: string; message?: string } }
    );
  }
}

const children: FakeChild[] = [];
const fork = vi.fn(() => {
  const child = new FakeChild(90000 + children.length);
  children.push(child);
  return child;
});

// `require("electron")` in src/helpers is CommonJS, which vi.mock cannot
// replace, so the stand-in goes into Node's own module cache instead.
const nodeRequire = createRequire(import.meta.url);
const ELECTRON_PATH = nodeRequire.resolve("electron");
const CLIENT_PATH = nodeRequire.resolve("../../../src/helpers/kokoroClient.js");
let realElectron: NodeJS.Module | undefined;

beforeAll(() => {
  realElectron = nodeRequire.cache[ELECTRON_PATH];
  nodeRequire.cache[ELECTRON_PATH] = {
    id: ELECTRON_PATH,
    filename: ELECTRON_PATH,
    loaded: true,
    exports: { utilityProcess: { fork: (...args: unknown[]) => fork(...(args as [])) } },
  } as NodeJS.Module;
  delete nodeRequire.cache[CLIENT_PATH];
});

afterAll(() => {
  if (realElectron) nodeRequire.cache[ELECTRON_PATH] = realElectron;
  else delete nodeRequire.cache[ELECTRON_PATH];
  delete nodeRequire.cache[CLIENT_PATH];
});

async function loadClient() {
  const KokoroClient = nodeRequire(CLIENT_PATH);
  const client = new KokoroClient();
  return { client, PREFETCH_HOLD_MS: KokoroClient.PREFETCH_HOLD_MS as number };
}

/** Let resolved promises run their handlers. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  children.length = 0;
  fork.mockClear();
  // The spawn handler lowers the child's OS priority; never touch a real pid.
  vi.spyOn(os, "setPriority").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("KokoroClient queue", () => {
  it("spawns the engine once and keeps one request in the child at a time", async () => {
    const { client } = await loadClient();

    const first = client.synthesize("one", { voice: "bm_lewis" });
    const second = client.synthesize("two", { voice: "bm_lewis" });

    expect(fork).toHaveBeenCalledTimes(1);
    const child = children[0];
    expect(child.posted.map((m) => m.args.text)).toEqual(["one"]);

    child.reply({ audio: "a1" });
    await expect(first).resolves.toEqual({ audio: "a1" });
    expect(child.posted.map((m) => m.args.text)).toEqual(["one", "two"]);

    child.reply({ audio: "a2" });
    await expect(second).resolves.toEqual({ audio: "a2" });
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it("lowers the child's priority once it spawns, and survives a refusal", async () => {
    const { client } = await loadClient();
    const setPriority = vi.mocked(os.setPriority);

    client.synthesize("one").catch(() => {});
    children[0].emit("spawn");
    expect(setPriority).toHaveBeenCalledWith(
      children[0].pid,
      os.constants.priority.PRIORITY_BELOW_NORMAL
    );

    client.unloadEngine();
    setPriority.mockImplementation(() => {
      throw new Error("EPERM");
    });
    client.synthesize("two").catch(() => {});
    expect(() => children[1].emit("spawn")).not.toThrow();
  });

  it("runs an interactive synth ahead of queued prefetch work", async () => {
    vi.useFakeTimers();
    const { client } = await loadClient();

    const head = client.synthesize("head");
    const lookahead = client.synthesize("lookahead", { priority: "prefetch" });
    const press = client.synthesize("press");
    const child = children[0];

    child.reply("head-audio");
    await head;
    // The press jumped the lookahead that was queued before it.
    expect(child.posted.map((m) => m.args.text)).toEqual(["head", "press"]);

    child.reply("press-audio");
    await press;
    // The lookahead is still inside its hold window, so it waits.
    expect(child.posted).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(400);
    expect(child.posted.map((m) => m.args.text)).toEqual(["head", "press", "lookahead"]);
    child.reply("lookahead-audio");
    await expect(lookahead).resolves.toBe("lookahead-audio");
  });

  it("runs the newest interactive synth on a channel before older ones it supersedes", async () => {
    vi.useFakeTimers();
    const { client } = await loadClient();
    const options = { channel: "readaloud", epoch: 1 };

    // Four fast skips: the first is in the engine, three wait behind it.
    const jobs = ["one", "two", "three", "four"].map((text) => client.synthesize(text, options));
    // Another channel's waiting sentence is not superseded by these.
    const converse = client.synthesize("reply", { channel: "converse", epoch: 1 });
    const child = children[0];

    child.reply("one-audio");
    await jobs[0];
    child.reply("four-audio");
    await jobs[3];
    child.reply("reply-audio");
    await converse;
    expect(child.posted.map((m) => m.args.text)).toEqual(["one", "four", "reply"]);

    // The skipped-over sentences still get their audio, as lookahead.
    await vi.advanceTimersByTimeAsync(400);
    child.reply("two-audio");
    await expect(jobs[1]).resolves.toBe("two-audio");
    // Each passed-over synth holds after the engine goes idle.
    await vi.advanceTimersByTimeAsync(400);
    child.reply("three-audio");
    await expect(jobs[2]).resolves.toBe("three-audio");
    expect(child.posted.map((m) => m.args.text)).toEqual(["one", "four", "reply", "two", "three"]);
  });

  it("promotes a passed-over synth when it is asked for again, without a second synthesis", async () => {
    vi.useFakeTimers();
    const { client } = await loadClient();
    const options = { channel: "readaloud", epoch: 1 };

    // Forward three times while "one" is in the engine, then Back to "two".
    const one = client.synthesize("one", options);
    const two = client.synthesize("two", options);
    const three = client.synthesize("three", options);
    const four = client.synthesize("four", options);
    const back = client.synthesize("two", options);
    expect(back).toBe(two);

    const child = children[0];
    child.reply("one-audio");
    await one;
    expect(child.posted.map((m) => m.args.text)).toEqual(["one", "two"]);
    child.reply("two-audio");
    await expect(back).resolves.toBe("two-audio");

    for (const [text, job] of [
      ["three", three],
      ["four", four],
    ] as const) {
      await vi.advanceTimersByTimeAsync(400);
      expect(child.posted[child.posted.length - 1].args.text).toBe(text);
      child.reply(`${text}-audio`);
      await job;
    }
    await vi.advanceTimersByTimeAsync(400);
    expect(child.posted.map((m) => m.args.text)).toEqual(["one", "two", "three", "four"]);
  });

  it("joins a request for the synth already running", async () => {
    const { client } = await loadClient();
    const options = { channel: "readaloud", epoch: 1, voice: "bm_lewis", speed: 1 };
    const first = client.synthesize("one", options);
    expect(client.synthesize("one", { ...options, priority: "prefetch" })).toBe(first);
    // A different voice is different audio.
    client.synthesize("one", { ...options, voice: "af_heart" }).catch(() => {});
    children[0].reply("one-audio");
    await first;
    expect(children[0].posted.map((m) => m.args.options.voice)).toEqual(["bm_lewis", "af_heart"]);
  });

  it("runs the awaited sentence's lookahead before synths a burst of skips passed over", async () => {
    vi.useFakeTimers();
    const { client } = await loadClient();
    const options = { channel: "readaloud", epoch: 1 };

    const one = client.synthesize("one", options);
    const two = client.synthesize("two", options);
    const three = client.synthesize("three", options);
    const child = children[0];
    child.reply("one-audio");
    await one;
    // "three" plays; its own lookahead is queued after the passed-over "two".
    const lookahead = client.synthesize("four", { ...options, priority: "prefetch" });
    child.reply("three-audio");
    await three;

    await vi.advanceTimersByTimeAsync(400);
    child.reply("four-audio");
    await expect(lookahead).resolves.toBe("four-audio");
    await vi.advanceTimersByTimeAsync(400);
    child.reply("two-audio");
    await expect(two).resolves.toBe("two-audio");
    expect(child.posted.map((m) => m.args.text)).toEqual(["one", "three", "four", "two"]);
  });

  it("holds a prefetch synth for the hold window before it may start", async () => {
    vi.useFakeTimers();
    const { client, PREFETCH_HOLD_MS } = await loadClient();

    const lookahead = client.synthesize("lookahead", { priority: "prefetch" });
    // Nothing eligible yet, so no child is even spawned.
    expect(fork).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(PREFETCH_HOLD_MS - 1);
    expect(fork).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(children[0].posted.map((m) => m.args.text)).toEqual(["lookahead"]);
    children[0].reply("audio");
    await expect(lookahead).resolves.toBe("audio");
  });

  it("drops queued synths from an older epoch on the same channel only", async () => {
    vi.useFakeTimers();
    const { client } = await loadClient();

    const running = client.synthesize("running", { epoch: 1, channel: "read" });
    const staleRead = client.synthesize("old read", {
      epoch: 1,
      channel: "read",
      priority: "prefetch",
    });
    const otherChannel = client.synthesize("converse", {
      epoch: 1,
      channel: "converse",
      priority: "prefetch",
    });

    const fresh = client.synthesize("new read", { epoch: 2, channel: "read" });
    await expect(staleRead).rejects.toMatchObject({ code: "stale-synth" });

    // A lower epoch is accepted as-is: a recreated player restarts at 0.
    const restarted = client.synthesize("restart", { epoch: 0, channel: "read" });

    const child = children[0];
    child.reply("r");
    await expect(running).resolves.toBe("r");
    child.reply("f");
    await expect(fresh).resolves.toBe("f");
    child.reply("s");
    await expect(restarted).resolves.toBe("s");

    await vi.advanceTimersByTimeAsync(400);
    child.reply("c");
    await expect(otherChannel).resolves.toBe("c");
    expect(child.posted.map((m) => m.args.text)).toEqual([
      "running",
      "new read",
      "restart",
      "converse",
    ]);
  });

  it("rejects with the child's own error code, or a generic one", async () => {
    const { client } = await loadClient();

    const coded = client.synthesize("one");
    children[0].reply({ code: "bad-voice", message: "Unknown voice" }, false);
    await expect(coded).rejects.toMatchObject({ code: "bad-voice", message: "Unknown voice" });

    const generic = client.synthesize("two");
    children[0].reply({}, false);
    await expect(generic).rejects.toMatchObject({ code: "kokoro-host-error" });
  });

  it("ignores a reply that does not belong to the request in flight", async () => {
    const { client } = await loadClient();

    const pending = client.synthesize("one");
    const child = children[0];
    child.emit("message", { id: 999, ok: true, result: "wrong" });
    child.emit("message", null);

    child.reply("right");
    await expect(pending).resolves.toBe("right");
  });

  it("gives up on a silent child and starts a fresh one next time", async () => {
    vi.useFakeTimers();
    const { client } = await loadClient();

    const stuck = client.synthesize("stuck");
    const behind = client.synthesize("behind");
    stuck.catch(() => {});
    behind.catch(() => {});

    await vi.advanceTimersByTimeAsync(120_000);
    await expect(stuck).rejects.toMatchObject({ code: "kokoro-host-timeout" });
    await expect(behind).rejects.toMatchObject({ code: "engine-unloaded" });
    expect(children[0].kill).toHaveBeenCalledTimes(1);

    const next = client.synthesize("next");
    expect(fork).toHaveBeenCalledTimes(2);
    children[1].reply("ok");
    await expect(next).resolves.toBe("ok");
  });
});

describe("KokoroClient engine state", () => {
  it("mirrors a load, and reports unloaded when no child exists", async () => {
    const { client } = await loadClient();
    expect(client.getEngineStatus()).toMatchObject({ loaded: false, loading: false });

    const load = client.loadEngine("kokoro-82m-v1.0-fp32");
    expect(client.getEngineStatus().loading).toBe(true);
    expect(children[0].posted[0]).toMatchObject({
      op: "load-engine",
      args: { modelId: "kokoro-82m-v1.0-fp32" },
    });

    children[0].reply({ loaded: true, coldStartMs: 1200, error: null });
    await load;
    expect(client.getEngineStatus()).toEqual({
      loaded: true,
      loading: false,
      coldStartMs: 1200,
      error: null,
    });

    client.unloadEngine();
    expect(client.getEngineStatus().loaded).toBe(false);
    expect(children[0].kill).toHaveBeenCalledTimes(1);
    // A second unload with no child is a no-op.
    expect(() => client.unloadEngine()).not.toThrow();
  });

  it("records why a load failed", async () => {
    const { client } = await loadClient();

    const load = client.loadEngine("kokoro-82m-v1.0-fp32");
    children[0].reply({ code: "model-missing", message: "No weights on disk" }, false);

    await expect(load).rejects.toMatchObject({ code: "model-missing" });
    expect(client.getEngineStatus()).toMatchObject({
      loading: false,
      error: "No weights on disk",
    });
  });

  it("rejects the work in flight when the child exits, and reports the exit code", async () => {
    const { client } = await loadClient();

    const load = client.loadEngine("kokoro-82m-v1.0-fp32");
    children[0].reply({ loaded: true, coldStartMs: 5, error: null });
    await load;

    const pending = client.synthesize("one");
    children[0].emit("exit", 3);
    await expect(pending).rejects.toMatchObject({ code: "kokoro-host-exited" });
    // The status mirror stays readable once the child is gone.
    expect(client.getEngineStatus()).toMatchObject({ loaded: false, loading: false });
    expect(client.child).toBeNull();
    expect(client.engineStatus.error).toBe("Kokoro host exited with code 3");
  });

  it("treats a clean exit as no error", async () => {
    const { client } = await loadClient();

    client.synthesize("one").catch(() => {});
    children[0].emit("exit", 0);
    expect(client.engineStatus.error).toBeNull();
  });

  it("still unloads when killing the child throws", async () => {
    const { client } = await loadClient();

    client.synthesize("one").catch(() => {});
    children[0].kill.mockImplementation(() => {
      throw new Error("already gone");
    });
    expect(() => client.unloadEngine()).not.toThrow();
    expect(client.child).toBeNull();
  });

  it("unloads the engine before deleting a model's files", async () => {
    const { client } = await loadClient();
    const deleteModel = vi.fn(async () => ({ success: true }));
    client.files = { deleteModel } as any;

    client.synthesize("one").catch(() => {});
    const child = children[0];

    await expect(client.deleteModel("kokoro-82m-v1.0-fp32")).resolves.toEqual({ success: true });
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(deleteModel).toHaveBeenCalledWith("kokoro-82m-v1.0-fp32");
    await settle();
  });

  it("passes disk operations straight to the file manager", async () => {
    const { client } = await loadClient();
    const files = {
      checkModelStatus: vi.fn(() => "status"),
      downloadKokoroModel: vi.fn(() => "download"),
      cancelDownload: vi.fn(() => "cancel"),
    };
    client.files = files as any;
    const progress = () => {};

    expect(client.checkModelStatus("m")).toBe("status");
    expect(client.downloadKokoroModel("m", progress)).toBe("download");
    expect(files.downloadKokoroModel).toHaveBeenCalledWith("m", progress);
    expect(client.cancelDownload()).toBe("cancel");
    expect(fork).not.toHaveBeenCalled();
  });
});
