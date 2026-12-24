import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Two ways the local AI cleanup server (llama-server) ended up running with
 * nothing pointing at it, so it kept its model in memory until the PC
 * restarted, quitting the app included:
 *
 * - stop() waits five seconds for the process to close and then moves on. A
 *   process that closed later still ran its close handler, which cleared the
 *   manager's state, by then describing the server started after it.
 * - Two starts that arrived while another model's server was running both
 *   waited for its stop, then both launched a server. Only the last one was
 *   tracked.
 */

const LlamaServerManager = require("../../../src/helpers/llamaServer");

/**
 * A child whose kill closes it on the next tick, as a real process does. With
 * `stuck` it never closes, like a process held by a graphics driver.
 */
function fakeChild({ stuck = false } = {}) {
  const child: any = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = undefined;
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    if (!stuck) {
      child.exitCode = 1;
      setImmediate(() => child.emit("close", 1));
    }
    return true;
  };
  return child;
}

let tmpDir: string;
let modelA: string;
let modelB: string;
const managers: any[] = [];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-llama-lifecycle-"));
  modelA = path.join(tmpDir, "a.gguf");
  modelB = path.join(tmpDir, "b.gguf");
  fs.writeFileSync(modelA, "a");
  fs.writeFileSync(modelB, "b");
});

afterEach(async () => {
  vi.useRealTimers();
  for (const manager of managers.splice(0)) {
    manager.stopHealthCheck();
    if (manager.idleCheckTimeout) clearTimeout(manager.idleCheckTimeout);
  }
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function managerWithFakeSpawn(options: { stuckFirst?: boolean } = {}) {
  const manager: any = new LlamaServerManager();
  managers.push(manager);
  const children: any[] = [];
  vi.spyOn(manager, "getServerBinaryPath").mockReturnValue("/fake/bin/llama-server.exe");
  vi.spyOn(manager, "findAvailablePort").mockResolvedValue(1);
  vi.spyOn(manager, "checkHealth").mockResolvedValue(true);
  vi.spyOn(manager, "startHealthCheck").mockImplementation(() => {});
  vi.spyOn(manager, "_scheduleIdleCheck").mockImplementation(() => {});
  vi.spyOn(manager, "_spawnServer").mockImplementation(() => {
    const child = fakeChild({ stuck: options.stuckFirst === true && children.length === 0 });
    children.push(child);
    return child;
  });
  return { manager, children };
}

describe("llama-server process that closes after it was replaced", () => {
  it("leaves the server that replaced it running and ready", async () => {
    const { manager, children } = managerWithFakeSpawn({ stuckFirst: true });
    await manager.start(modelA);
    const stuck = children[0];

    // The stuck process does not close, so stop() gives up after five seconds.
    vi.useFakeTimers();
    const stopping = manager.stop();
    await vi.advanceTimersByTimeAsync(5000);
    await stopping;
    vi.useRealTimers();

    await manager.start(modelB);
    const replacement = children[1];
    expect(manager.process).toBe(replacement);

    stuck.emit("close", 1);
    stuck.emit("error", new Error("late error from the old process"));

    expect(manager.process).toBe(replacement);
    expect(manager.ready).toBe(true);
  });

  it("still clears its state when the running server closes", async () => {
    const { manager, children } = managerWithFakeSpawn();
    await manager.start(modelA);

    children[0].emit("close", 1);

    expect(manager.process).toBeNull();
    expect(manager.ready).toBe(false);
  });
});

describe("llama-server asked for a new model by two callers at once", () => {
  it("launches one server for both", async () => {
    const { manager, children } = managerWithFakeSpawn();
    await manager.start(modelA);

    await Promise.all([manager.start(modelB), manager.start(modelB)]);

    expect(children).toHaveLength(2);
    expect(manager.process).toBe(children[1]);
    expect(children[0].killed).toBe(true);
    expect(manager.modelPath).toBe(modelB);
  });
});

describe("llama-server asked for another model while one is still loading", () => {
  // The second caller was handed the first one's model, and the app then took it
  // for the model it had asked for until the server was stopped.
  it("loads the other model next", async () => {
    const { manager, children } = managerWithFakeSpawn();
    const modelAtReturn: string[] = [];
    const start = (model: string) =>
      manager.start(model).then(() => modelAtReturn.push(manager.modelPath));

    await Promise.all([start(modelA), start(modelB), start(modelB)]);

    expect(modelAtReturn).toEqual([modelA, modelB, modelB]);
    expect(children).toHaveLength(2);
    expect(children[0].killed).toBe(true);
    expect(manager.process).toBe(children[1]);
    expect(manager.startupPromise).toBeNull();
  });

  it("ends on the model that was asked for last", async () => {
    const { manager } = managerWithFakeSpawn();
    await Promise.all([manager.start(modelA), manager.start(modelB), manager.start(modelA)]);
    expect(manager.modelPath).toBe(modelA);
    expect(manager.ready).toBe(true);
  });

  it("loads it even when the first model could not be loaded", async () => {
    const { manager, children } = managerWithFakeSpawn();
    const missing = manager.start(path.join(tmpDir, "missing.gguf"));
    const other = manager.start(modelB);
    await expect(missing).rejects.toThrow(/not found/);
    await other;
    expect(children).toHaveLength(1);
    expect(manager.modelPath).toBe(modelB);
  });
});

describe("llama-server that never answers its readiness check", () => {
  // A start that timed out left the process running, not ready and with no
  // idle timer, so it held its model in memory until the next cleanup or quit.
  it("is killed when the start gives up", async () => {
    const { manager, children } = managerWithFakeSpawn();
    manager.checkHealth.mockResolvedValue(false);

    vi.useFakeTimers();
    const starting = manager.start(modelA);
    const outcome = expect(starting).rejects.toThrow(/failed to start within/);
    await vi.advanceTimersByTimeAsync(61_000);
    await outcome;

    expect(children).toHaveLength(1);
    expect(children[0].killed).toBe(true);
    expect(manager.process).toBeNull();
    expect(manager.ready).toBe(false);
    expect(manager.apiKey).toBeNull();
  });

  it("still reports a process that died during startup", async () => {
    const { manager, children } = managerWithFakeSpawn();
    manager.checkHealth.mockResolvedValue(false);

    const starting = manager.start(modelA);
    const outcome = expect(starting).rejects.toThrow(/died during startup/);
    await new Promise((resolve) => setImmediate(resolve));
    children[0].emit("close", 3);
    await outcome;

    expect(manager.process).toBeNull();
  });
});
