import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: () => tmpdir(),
    isReady: () => false,
  },
}));

const WhisperServerManager = require("../../../src/helpers/whisperServer");
const GpuBinaryManager = require("../../../src/helpers/gpuBinaryManager");

/**
 * The CUDA engine is downloaded at runtime, so the server starts it only while
 * its files carry the publisher's signature. An engine that fails the check is
 * never spawned: dictation runs on the CPU engine and the user is told why.
 */
describe("WhisperServerManager CUDA engine signature gate", () => {
  let tempDir: string;
  let modelPath: string;
  let cudaPath: string;
  let cpuPath: string;
  let manager: any;
  let startWithBinary: ReturnType<typeof vi.spyOn>;
  let verifyCudaEngine: ReturnType<typeof vi.spyOn>;
  let notifications: any[];

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "pt-engine-gate-"));
    modelPath = path.join(tempDir, "ggml-test.bin");
    writeFileSync(modelPath, "model");
    cudaPath = path.join(tempDir, "whisper-server-win32-x64-cuda.exe");
    cpuPath = path.join(tempDir, "whisper-server-win32-x64.exe");

    vi.spyOn(GpuBinaryManager.prototype, "provideCudaRuntime").mockResolvedValue(null);
    verifyCudaEngine = vi.spyOn(GpuBinaryManager.prototype, "verifyCudaEngine");

    manager = new WhisperServerManager();
    startWithBinary = vi.spyOn(manager, "_startWithBinary").mockResolvedValue(undefined);
    vi.spyOn(manager, "getServerBinaryPath").mockReturnValue(cudaPath);
    vi.spyOn(manager, "getCpuServerBinaryPath").mockReturnValue(cpuPath);
    notifications = [];
    manager.onEngineFallbackChanged = (payload: any) => notifications.push(payload);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("runs an engine that passes the check", async () => {
    verifyCudaEngine.mockResolvedValue({ ok: true });

    await manager._doStart(modelPath);

    expect(verifyCudaEngine).toHaveBeenCalledWith(cudaPath);
    expect(startWithBinary).toHaveBeenCalledTimes(1);
    expect(startWithBinary).toHaveBeenCalledWith(cudaPath, modelPath, {}, expect.any(Function));
    expect(manager.cudaDisabledForSession).toBe(false);
  });

  it("never spawns an unsigned engine and does not retry it on a timer", async () => {
    verifyCudaEngine.mockResolvedValue({
      ok: false,
      kind: "unsigned_engine",
      message: "ggml-cuda.dll has no valid signature (NotSigned)",
      file: path.join(tempDir, "ggml-cuda.dll"),
    });

    await manager._doStart(modelPath);

    expect(startWithBinary).toHaveBeenCalledTimes(1);
    expect(startWithBinary).toHaveBeenCalledWith(cpuPath, modelPath, {}, expect.any(Function));
    const fallback = manager.getEngineStatus().fallback;
    expect(fallback.diagnostic).toMatchObject({
      kind: "unsigned_engine",
      message: "ggml-cuda.dll has no valid signature (NotSigned)",
    });
    // Only installing the engine again can fix the files.
    expect(fallback.nextRetryAt).toBeNull();
    expect(notifications).toEqual([
      expect.objectContaining({ active: true, kind: "unsigned_engine" }),
    ]);
  });

  it("retries later when Windows could not run the check", async () => {
    verifyCudaEngine.mockResolvedValue({
      ok: false,
      kind: "engine_check_failed",
      message: "Windows could not check the GPU engine's signature: spawn ENOENT",
      file: null,
    });

    await manager._doStart(modelPath);

    expect(startWithBinary).toHaveBeenCalledTimes(1);
    expect(startWithBinary).toHaveBeenCalledWith(cpuPath, modelPath, {}, expect.any(Function));
    const fallback = manager.getEngineStatus().fallback;
    expect(fallback.diagnostic.kind).toBe("engine_check_failed");
    expect(fallback.nextRetryAt).toEqual(expect.any(Number));
  });

  it("stops retrying on a PC that will not run the check at all", async () => {
    verifyCudaEngine.mockResolvedValue({
      ok: false,
      kind: "engine_check_blocked",
      message: "This PC does not let PrivateTranscribe run Windows PowerShell: spawn UNKNOWN",
      file: null,
    });

    await manager._doStart(modelPath);

    expect(startWithBinary).toHaveBeenCalledTimes(1);
    expect(startWithBinary).toHaveBeenCalledWith(cpuPath, modelPath, {}, expect.any(Function));
    const fallback = manager.getEngineStatus().fallback;
    expect(fallback.diagnostic.kind).toBe("engine_check_blocked");
    expect(fallback.nextRetryAt).toBeNull();
  });

  it("tries the engine again once it has been installed again", async () => {
    verifyCudaEngine.mockResolvedValueOnce({
      ok: false,
      kind: "unsigned_engine",
      message: "whisper-server-win32-x64-cuda.exe has no valid signature (HashMismatch)",
      file: cudaPath,
    });
    await manager._doStart(modelPath);
    expect(manager.getEngineStatus().fallback.nextRetryAt).toBeNull();

    // download-cuda-binary calls this after a successful install.
    await manager.invalidateServerCache();
    verifyCudaEngine.mockResolvedValueOnce({ ok: true });
    startWithBinary.mockClear();
    await manager._doStart(modelPath);

    expect(startWithBinary).toHaveBeenCalledWith(cudaPath, modelPath, {}, expect.any(Function));
    expect(manager.getEngineStatus().fallback.diagnostic).toBeNull();
  });
});
