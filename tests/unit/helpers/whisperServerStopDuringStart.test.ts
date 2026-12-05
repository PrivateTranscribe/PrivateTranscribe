import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    isReady: () => false,
  },
}));

/**
 * Quitting the app stops whisper-server while it may still be loading its
 * model. The stop killed the starting process, the start read that as the CUDA
 * engine dying on its own, marked the GPU failed and launched the CPU engine,
 * after the quit had already finished waiting for its servers. That CPU server
 * then outlived the app. A stop that lands before the spawn let the start
 * launch its server afterwards in the same way.
 */

const WhisperServerManager = require("../../../src/helpers/whisperServer");
const GpuBinaryManager = require("../../../src/helpers/gpuBinaryManager");

const CUDA_BINARY = "/fake/bin/whisper-server-cuda.exe";
const CPU_BINARY = "/fake/bin/whisper-server.exe";

/** A child that closes when it is killed, like a real process does. */
function fakeChild() {
  const child: any = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = undefined;
  child.exitCode = null;
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    setImmediate(() => child.emit("close", 1));
    return true;
  };
  return child;
}

let tempDir: string;
let modelPath: string;
const managers: any[] = [];

beforeEach(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), "pt-whisper-stop-"));
  modelPath = path.join(tempDir, "ggml-base.bin");
  writeFileSync(modelPath, "model");
  vi.spyOn(GpuBinaryManager.prototype, "provideCudaRuntime").mockResolvedValue(null);
  // The fake engines here carry no signature; the check has its own tests.
  vi.spyOn(GpuBinaryManager.prototype, "verifyCudaEngine").mockResolvedValue({ ok: true });
});

afterEach(async () => {
  // A start that got away keeps polling; end it so it cannot leak into the
  // next test.
  for (const manager of managers.splice(0)) {
    await manager.stop().catch(() => {});
  }
  vi.restoreAllMocks();
  rmSync(tempDir, { recursive: true, force: true });
});

/** A manager whose engine never answers its health check, so it stays starting. */
function startingManager(serverBinary: string) {
  const manager: any = new WhisperServerManager();
  managers.push(manager);
  const children: any[] = [];
  vi.spyOn(manager, "getServerBinaryPath").mockReturnValue(serverBinary);
  vi.spyOn(manager, "getCpuServerBinaryPath").mockReturnValue(CPU_BINARY);
  vi.spyOn(manager, "getFFmpegPath").mockReturnValue(null);
  vi.spyOn(manager, "findAvailablePort").mockResolvedValue(1);
  vi.spyOn(manager, "startHealthCheck").mockImplementation(() => {});
  vi.spyOn(manager, "_scheduleIdleCheck").mockImplementation(() => {});
  vi.spyOn(manager, "checkHealth").mockResolvedValue(false);
  vi.spyOn(manager, "_spawnServer").mockImplementation(() => {
    const child = fakeChild();
    children.push(child);
    return child;
  });
  return { manager, children };
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(condition()).toBe(true);
}

describe("whisper-server stopped while it is starting", () => {
  it("does not fall back to the CPU engine when the app stops the CUDA engine", async () => {
    const { manager, children } = startingManager(CUDA_BINARY);
    const notices: unknown[] = [];
    manager.onEngineFallbackChanged = (payload: unknown) => notices.push(payload);

    const starting = manager.start(modelPath);
    starting.catch(() => {});
    await waitFor(() => children.length === 1);

    await manager.stop({ cancelStartup: true });
    // The start notices a dead engine on its next 100 ms poll; give a late
    // fallback spawn time to show up.
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(children).toHaveLength(1);
    expect(manager.process).toBeNull();
    expect(manager.cudaDisabledForSession).toBe(false);
    expect(notices).toEqual([]);
    await expect(starting).rejects.toMatchObject({ code: "WHISPER_START_CANCELLED" });
  });

  it("launches nothing when the stop comes before the engine was spawned", async () => {
    const { manager, children } = startingManager(CPU_BINARY);
    let releasePort: (port: number) => void = () => {};
    manager.findAvailablePort.mockImplementation(
      () => new Promise<number>((resolve) => (releasePort = resolve))
    );

    const starting = manager.start(modelPath);
    starting.catch(() => {});
    await waitFor(() => manager.findAvailablePort.mock.calls.length === 1);

    await manager.stop({ cancelStartup: true });
    releasePort(1);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(children).toHaveLength(0);
    expect(manager.process).toBeNull();
    await expect(starting).rejects.toMatchObject({ code: "WHISPER_START_CANCELLED" });
  });

  it("starts again for the next request after the stop", async () => {
    const { manager, children } = startingManager(CPU_BINARY);
    const starting = manager.start(modelPath);
    starting.catch(() => {});
    await waitFor(() => children.length === 1);

    await manager.stop({ cancelStartup: true });
    await expect(starting).rejects.toMatchObject({ code: "WHISPER_START_CANCELLED" });

    manager.checkHealth.mockResolvedValue(true);
    await manager.start(modelPath);

    expect(children).toHaveLength(2);
    expect(manager.process).toBe(children[1]);
    expect(manager.ready).toBe(true);
  });

  it("still falls back to the CPU engine when the CUDA engine dies on its own", async () => {
    const { manager, children } = startingManager(CUDA_BINARY);
    manager._spawnServer.mockImplementation((binary: string) => {
      const child = fakeChild();
      children.push(child);
      if (binary === CUDA_BINARY) {
        setImmediate(() => {
          child.exitCode = 1;
          child.emit("close", 1);
        });
      } else {
        manager.checkHealth.mockResolvedValue(true);
      }
      return child;
    });

    await manager.start(modelPath);

    expect(children).toHaveLength(2);
    expect(manager.process).toBe(children[1]);
    expect(manager.cudaDisabledForSession).toBe(true);
  });

  it("does not cancel a start when a changed setting stops the engine", async () => {
    const { manager, children } = startingManager(CPU_BINARY);
    const starting = manager.start(modelPath);
    starting.catch(() => {});
    await waitFor(() => children.length === 1);

    // A plain stop, as a settings change or an idle stop makes, kills the
    // starting process exactly as before: the start fails as it always did,
    // with no new cancel code.
    await manager.stop();

    await expect(starting).rejects.toThrow(/died during startup/);
  });
});
