import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Both duckers run their Windows scripts in a warm PowerShell worker, not in a
 * fresh PowerShell that compiles C# on every dictation and every read (#160).
 *
 * The scripts themselves are unchanged, so the rule that saved Kristian's
 * volume still holds inside the worker: the state file is written before any
 * volume moves. A duck is never retried on the one-shot path (a half-run duck
 * must not be applied twice); a restore is.
 */

const DUCK_MODULE = "../../../src/helpers/audioDuckingManager.js";
const READ_MODULE = "../../../src/helpers/readAloudDucking.js";

let tmpDir: string;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

beforeEach(() => {
  delete process.env.PRIVATETRANSCRIBE_DIAG_DISABLE_AUDIO_DUCKING;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-warm-duck-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("dictation ducking runs in the warm worker", () => {
  it("sends the duck, state file before volume, and the restore to the worker", async () => {
    const mod = (await import(DUCK_MODULE)) as any;
    const run = vi
      .spyOn(mod.duckWorker, "run")
      .mockResolvedValueOnce("0.8000|False")
      .mockResolvedValueOnce("");
    const hold = vi.spyOn(mod.duckWorker, "hold");
    const release = vi.spyOn(mod.duckWorker, "release");
    const manager = new mod.AudioDuckingManager({
      platform: "win32",
      logger,
      stateFilePath: path.join(tmpDir, "audio-ducking-state.json"),
    });

    await manager.duck({ mode: "duck", duckLevel: 0.5 });
    expect(hold, "the worker stays for this duck's restore").toHaveBeenCalledTimes(1);
    await manager.restore();
    expect(release).toHaveBeenCalledTimes(1);

    expect(run).toHaveBeenCalledTimes(2);
    const [duckBody, duckOptions] = run.mock.calls[0];
    expect(duckBody).not.toContain("Add-Type");
    const write = duckBody.indexOf("WriteAllText");
    const set = duckBody.indexOf("[Audio]::SetVolume");
    expect(write).toBeGreaterThan(-1);
    expect(write, "the state file is on disk before the volume moves").toBeLessThan(set);
    expect(duckOptions).toMatchObject({ retryOneShot: false });

    const [restoreBody, restoreOptions] = run.mock.calls[1];
    expect(restoreBody).toContain("[Audio]::SetVolume([float]::Parse('0.8000'");
    expect(restoreOptions).toMatchObject({ retryOneShot: true });
  });
});

describe("a restore the worker could not run keeps the state file", () => {
  it("dictation ducking", async () => {
    const mod = (await import(DUCK_MODULE)) as any;
    const statePath = path.join(tmpDir, "audio-ducking-state.json");
    vi.spyOn(mod.duckWorker, "run")
      .mockImplementationOnce(async () => {
        // The real duck script writes the state file before the volume moves.
        fs.writeFileSync(statePath, JSON.stringify({ version: 1, volume: 0.8, muted: false }));
        return "0.8000|False";
      })
      .mockRejectedValueOnce(new Error("worker script failed: boom"));
    const manager = new mod.AudioDuckingManager({
      platform: "win32",
      logger,
      stateFilePath: statePath,
    });

    await manager.duck({ mode: "duck", duckLevel: 0.5 });
    await manager.restore();

    expect(fs.existsSync(statePath), "the next restore or start repairs from it").toBe(true);
  });

  it("Read Aloud ducking", async () => {
    const mod = (await import(READ_MODULE)) as any;
    const statePath = path.join(tmpDir, "readaloud-ducking-state.txt");
    const row = "4242|0.8000|0.2400|{0.0.0.00000000}.{abc}|C:\\Apps\\music.exe%b{x}";
    vi.spyOn(mod.sessionWorker, "run")
      .mockResolvedValueOnce(row)
      .mockRejectedValueOnce(new Error("worker script failed: boom"));
    const ducking = new mod.ReadAloudDucking({
      platform: "win32",
      logger,
      stateFilePath: statePath,
    });

    await ducking.duckOthers();
    expect(fs.existsSync(statePath)).toBe(true);
    await ducking.restore();

    expect(fs.existsSync(statePath), "the next start repairs from it").toBe(true);
  });
});

describe("a Read Aloud duck that fails partway is put back at the end of the read", () => {
  it("restores from the state file and removes it", async () => {
    const mod = (await import(READ_MODULE)) as any;
    const statePath = path.join(tmpDir, "readaloud-ducking-state.txt");
    const ducking = new mod.ReadAloudDucking({
      platform: "win32",
      logger,
      stateFilePath: statePath,
    });
    const run = vi
      .spyOn(mod.sessionWorker, "run")
      .mockImplementationOnce(async () => {
        // The C# writes the file, lowers one app, then throws.
        ducking._writeState([
          {
            pid: 4242,
            instanceId: "{0.0.0.00000000}.{abc}",
            priorVolume: "0.8000",
            duckedVolume: "0.2400",
          },
        ]);
        throw new Error("worker script failed: boom");
      })
      .mockResolvedValueOnce("restored=1");

    await ducking.duckOthers();
    expect(ducking.ducked).toBe(false);
    await ducking.restore();

    const [restoreBody] = run.mock.calls[1];
    expect(restoreBody).toContain("[AudioSessions]::RestoreSessions(");
    expect(restoreBody).toContain("{0.0.0.00000000}.{abc}");
    expect(fs.existsSync(statePath), "the file goes once the levels are back").toBe(false);
  });
});

describe("Read Aloud ducking runs in the warm worker", () => {
  it("sends the duck and the restore to the worker", async () => {
    const mod = (await import(READ_MODULE)) as any;
    const row = "4242|0.8000|0.2400|{0.0.0.00000000}.{abc}|C:\\Apps\\music.exe%b{x}";
    const run = vi
      .spyOn(mod.sessionWorker, "run")
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce("restored=1");
    const hold = vi.spyOn(mod.sessionWorker, "hold");
    const release = vi.spyOn(mod.sessionWorker, "release");
    const ducking = new mod.ReadAloudDucking({
      platform: "win32",
      logger,
      stateFilePath: path.join(tmpDir, "readaloud-ducking-state.txt"),
    });

    await ducking.duckOthers();
    expect(hold, "the worker stays for this read's restore").toHaveBeenCalledTimes(1);
    await ducking.restore();
    expect(release).toHaveBeenCalledTimes(1);

    expect(run).toHaveBeenCalledTimes(2);
    const [duckBody, duckOptions] = run.mock.calls[0];
    expect(duckBody).toContain("[AudioSessions]::DuckOthers(");
    expect(duckBody).not.toContain("Add-Type");
    expect(duckOptions).toMatchObject({ retryOneShot: false });
    const [restoreBody, restoreOptions] = run.mock.calls[1];
    expect(restoreBody).toContain("[AudioSessions]::RestoreSessions(");
    expect(restoreOptions).toMatchObject({ retryOneShot: true });
  });
});
