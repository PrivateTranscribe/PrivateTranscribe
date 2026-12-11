import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const {
  prepareDictationSpeech,
  prewarmDictationSpeech,
  disposeSpareDictationSpeech,
  detectSpeechRegionsIsolated,
} = require("../../../src/helpers/dictationSpeechRunner");

afterEach(() => {
  disposeSpareDictationSpeech();
  vi.useRealTimers();
});

function start(options = {}) {
  const child = Object.assign(new EventEmitter(), {
    kill: vi.fn(),
    postMessage: vi.fn(),
  });
  const pcm = Buffer.from([1, 0, 2, 0]);
  const result = prepareDictationSpeech(pcm, {
    modelPath: "model.onnx",
    createProcess: () => child,
    ...options,
  });
  return { child, pcm, result };
}

describe("speech detector process isolation", () => {
  it("falls back on a native access violation and accepts the next recording", async () => {
    const first = start();
    first.child.emit("spawn");
    first.child.emit("exit", 0xc0000005);
    expect(await first.result).toEqual({ available: false, reason: "worker-exited" });
    expect(first.pcm).toEqual(Buffer.from([1, 0, 2, 0]));

    const next = start();
    expect(next.child.postMessage).not.toHaveBeenCalled();
    next.child.emit("spawn");
    expect(next.child.postMessage).toHaveBeenCalledWith({
      pcm: Uint8Array.from(next.pcm),
      modelPath: "model.onnx",
    });
    next.child.emit("message", {
      ok: true,
      pcm: Uint8Array.from(next.pcm),
      mode: "unchanged",
      regions: 0,
    });
    next.child.emit("exit", 0);
    expect(await next.result).toEqual({
      available: true,
      pcm: next.pcm,
      mode: "unchanged",
      regions: 0,
    });
    expect(next.child.kill).toHaveBeenCalledOnce();
  });

  it.each(["abort", "timeout"])("never sends audio after %s before spawn", async (action) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { child, result } = start({ signal: controller.signal, timeoutMs: 10 });
    if (action === "abort") controller.abort();
    else await vi.advanceTimersByTimeAsync(10);
    child.emit("spawn");
    expect(await result).toEqual({
      available: false,
      reason: action === "abort" ? "cancelled" : "timeout",
    });
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(child.postMessage).not.toHaveBeenCalled();
  });

  it("falls back if spawning or sending fails", async () => {
    const failed = start({
      createProcess: () => {
        throw new Error("spawn failed");
      },
    });
    expect(await failed.result).toMatchObject({ available: false });
    const { child, result } = start();
    child.postMessage.mockImplementation(() => {
      throw new Error("channel closed");
    });
    child.emit("spawn");
    expect(await result).toMatchObject({ available: false });
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it("rejects malformed results without touching the original audio", async () => {
    const { child, result, pcm } = start();
    child.emit("message", { ok: true, pcm: "invalid" });
    expect(await result).toEqual({ available: false, reason: "invalid-result" });
    expect(pcm).toEqual(Buffer.from([1, 0, 2, 0]));
  });

  it("asks for regions only and returns them without touching the audio", async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage: vi.fn() });
    const pcm = Buffer.from([1, 0, 2, 0]);
    const result = detectSpeechRegionsIsolated(pcm, {
      modelPath: "model.onnx",
      createProcess: () => child,
    });
    child.emit("spawn");
    expect(child.postMessage).toHaveBeenCalledWith({
      pcm: Uint8Array.from(pcm),
      modelPath: "model.onnx",
      regionsOnly: true,
    });
    child.emit("message", {
      ok: true,
      speechRegions: [
        [0, 1600],
        [3200, 4800],
      ],
    });
    expect(await result).toEqual({
      available: true,
      regions: [
        { start: 0, end: 1600 },
        { start: 3200, end: 4800 },
      ],
    });
  });

  it("treats a regions reply without regions as unavailable", async () => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage: vi.fn() });
    const result = detectSpeechRegionsIsolated(Buffer.from([1, 0]), {
      modelPath: "model.onnx",
      createProcess: () => child,
    });
    child.emit("spawn");
    child.emit("message", { ok: true, pcm: new Uint8Array(2) });
    expect(await result).toEqual({ available: false, reason: "invalid-result" });
  });
});

function fakeChild() {
  return Object.assign(new EventEmitter(), { kill: vi.fn(), postMessage: vi.fn() });
}

const reply = (pcm: Buffer) => ({
  ok: true,
  pcm: Uint8Array.from(pcm),
  mode: "tail",
  regions: 1,
  speechEndSample: 1,
});

// The detector for a dictation starts with the recording, so the fork, the
// model check and the detector build are done when the key is released. Each
// process still serves one request only.
describe("speech detector started ahead of the dictation", () => {
  const pcm = Buffer.from([1, 0, 2, 0]);

  it("warms a spare, then sends it the dictation without a new process", async () => {
    const spare = fakeChild();
    const createProcess = vi.fn(() => spare);
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess });
    spare.emit("spawn");
    expect(spare.postMessage).toHaveBeenCalledWith({ warm: true, modelPath: "model.onnx" });

    const result = prepareDictationSpeech(pcm, { modelPath: "model.onnx", createProcess });
    await Promise.resolve();
    expect(createProcess).toHaveBeenCalledTimes(1);
    expect(spare.postMessage).toHaveBeenLastCalledWith({
      pcm: Uint8Array.from(pcm),
      modelPath: "model.onnx",
    });
    spare.emit("message", reply(pcm));
    expect(await result).toMatchObject({ available: true, mode: "tail", prestarted: true });
    expect(spare.kill).toHaveBeenCalledOnce();
  });

  it("sends the dictation after the warm message when the spare is still spawning", async () => {
    const spare = fakeChild();
    const createProcess = vi.fn(() => spare);
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess });

    const result = prepareDictationSpeech(pcm, { modelPath: "model.onnx", createProcess });
    await Promise.resolve();
    expect(spare.postMessage).not.toHaveBeenCalled();
    spare.emit("spawn");
    expect(spare.postMessage.mock.calls.map(([message]) => Object.keys(message))).toEqual([
      ["warm", "modelPath"],
      ["pcm", "modelPath"],
    ]);
    spare.emit("message", reply(pcm));
    expect(await result).toMatchObject({ available: true });
  });

  it("kills a spare disposed before it spawned, once it has a PID", () => {
    const spare = fakeChild();
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess: () => spare });
    // Quit or an engine switch right after the key press.
    disposeSpareDictationSpeech();
    spare.kill.mockClear();

    spare.emit("spawn");

    expect(spare.kill).toHaveBeenCalledOnce();
    expect(spare.postMessage).not.toHaveBeenCalled();
  });

  it("uses a spare once: the next dictation gets a new process", async () => {
    const spare = fakeChild();
    const next = fakeChild();
    const createProcess = vi.fn().mockReturnValueOnce(spare).mockReturnValueOnce(next);
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess });
    spare.emit("spawn");
    const first = prepareDictationSpeech(pcm, { modelPath: "model.onnx", createProcess });
    await Promise.resolve();
    spare.emit("message", reply(pcm));
    await first;

    const second = prepareDictationSpeech(pcm, { modelPath: "model.onnx", createProcess });
    await Promise.resolve();
    expect(createProcess).toHaveBeenCalledTimes(2);
    next.emit("spawn");
    next.emit("message", reply(pcm));
    expect(await second).toMatchObject({ available: true });
  });

  it.each(["exit", "error"])(
    "falls back to a new process when the spare's %s comes before the dictation",
    async (event) => {
      const spare = fakeChild();
      const fresh = fakeChild();
      const createProcess = vi.fn().mockReturnValueOnce(spare).mockReturnValueOnce(fresh);
      prewarmDictationSpeech({ modelPath: "model.onnx", createProcess });
      spare.emit("spawn");
      spare.emit(event, 1);

      const result = prepareDictationSpeech(pcm, { modelPath: "model.onnx", createProcess });
      await Promise.resolve();
      expect(createProcess).toHaveBeenCalledTimes(2);
      fresh.emit("spawn");
      fresh.emit("message", reply(pcm));
      expect(await result).toMatchObject({ available: true });
    }
  );

  it("retries in a new process when the spare dies during the dictation", async () => {
    const spare = fakeChild();
    const fresh = fakeChild();
    const createProcess = vi.fn().mockReturnValueOnce(spare).mockReturnValueOnce(fresh);
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess });
    spare.emit("spawn");

    const result = prepareDictationSpeech(pcm, { modelPath: "model.onnx", createProcess });
    await Promise.resolve();
    spare.emit("exit", 0xc0000005);
    await vi.waitFor(() => expect(createProcess).toHaveBeenCalledTimes(2));
    fresh.emit("spawn");
    fresh.emit("message", reply(pcm));
    const retried = await result;
    expect(retried).toMatchObject({ available: true, mode: "tail" });
    expect(retried.prestarted).toBeUndefined();
  });

  it("keeps one spare for repeated starts and kills it when nobody uses it", async () => {
    vi.useFakeTimers();
    const spare = fakeChild();
    const createProcess = vi.fn(() => spare);
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess, idleMs: 1000 });
    spare.emit("spawn");
    await vi.advanceTimersByTimeAsync(900);
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess, idleMs: 1000 });
    expect(createProcess).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(900);
    expect(spare.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(spare.kill).toHaveBeenCalledOnce();
  });

  it("does not hand a spare to a file's region request", async () => {
    const spare = fakeChild();
    const fresh = fakeChild();
    const createProcess = vi.fn().mockReturnValueOnce(spare).mockReturnValueOnce(fresh);
    prewarmDictationSpeech({ modelPath: "model.onnx", createProcess });
    spare.emit("spawn");

    detectSpeechRegionsIsolated(pcm, { modelPath: "model.onnx", createProcess });
    expect(createProcess).toHaveBeenCalledTimes(2);
    expect(spare.postMessage).toHaveBeenCalledTimes(1);
  });
});
