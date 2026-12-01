/**
 * Cancelling a Parakeet download while the archive is being unpacked said
 * "Download cancelled", but the unpack ran on and the model was installed
 * anyway. downloadFile is swapped for a stand-in that delivers a real small
 * .tar.bz2 before parakeet.js loads, because it destructures it at require
 * time. The system tar unpacks it.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => os.tmpdir(), isReady: () => false },
}));

const { getTarCommand } = require("../../../src/helpers/systemTar");
const downloadUtils = require("../../../src/helpers/downloadUtils");
const realDownloadFile = downloadUtils.downloadFile;
let archive = "";
downloadUtils.downloadFile = async (_url: string, destPath: string) => {
  fs.copyFileSync(archive, destPath);
};
const parakeetPath = require.resolve("../../../src/helpers/parakeet");
delete require.cache[parakeetPath];
const ParakeetManager = require("../../../src/helpers/parakeet");
const registry = require("../../../src/models/modelRegistryData.json");

const MODEL = Object.keys(registry.parakeetModels)[0];
const EXTRACT_DIR = registry.parakeetModels[MODEL].extractDir;

let sourceDir: string;
let tmpDir: string;
let manager: any;
let events: string[];

const download = () =>
  manager.downloadParakeetModel(MODEL, (event: { type: string }) => events.push(event.type));

const leftovers = () => fs.readdirSync(tmpDir);

beforeAll(() => {
  sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-parakeet-archive-"));
  fs.mkdirSync(path.join(sourceDir, EXTRACT_DIR));
  fs.writeFileSync(path.join(sourceDir, EXTRACT_DIR, "tokens.txt"), "tokens");
  fs.writeFileSync(path.join(sourceDir, EXTRACT_DIR, "encoder.int8.onnx"), "weights");
  const result = spawnSync(getTarCommand(), ["-cjf", "model.tar.bz2", EXTRACT_DIR], {
    cwd: sourceDir,
    windowsHide: true,
  });
  expect(result.status).toBe(0);
  archive = path.join(sourceDir, "model.tar.bz2");
});

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-parakeet-cancel-"));
  manager = new ParakeetManager();
  manager.getModelsDir = () => tmpDir;
  events = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterAll(() => {
  downloadUtils.downloadFile = realDownloadFile;
  delete require.cache[parakeetPath];
  fs.rmSync(sourceDir, { recursive: true, force: true });
});

describe("cancelling a Parakeet download once the file is in", () => {
  it("installs nothing when the cancel comes as unpacking starts", async () => {
    let cancelResult: any;
    const onEvent = (event: { type: string }) => {
      events.push(event.type);
      if (event.type === "installing") cancelResult = manager.cancelDownload();
    };

    await expect(manager.downloadParakeetModel(MODEL, onEvent)).rejects.toThrow(
      "Download interrupted by user"
    );

    expect(await cancelResult).toMatchObject({ success: true });
    expect(events).not.toContain("complete");
    expect(leftovers()).toEqual([]);
  });

  it("stops a running tar and cleans up after it has exited", async () => {
    let tar: any;
    let cancelResult: Promise<unknown> | undefined;
    manager._spawnTar = (command: string, args: string[], options: object) => {
      tar = spawn(command, args, options);
      // The click arrives over IPC, after the spawn has returned.
      cancelResult = new Promise((resolve) => setImmediate(resolve)).then(() =>
        manager.cancelDownload()
      );
      return tar;
    };

    await expect(download()).rejects.toThrow("Download interrupted by user");

    expect(await cancelResult).toMatchObject({ success: true });
    expect(tar.killed).toBe(true);
    expect(events).not.toContain("complete");
    expect(leftovers()).toEqual([]);
  });

  it("removes the model when the cancel lands while it moves into place", async () => {
    const realRename = fs.promises.rename;
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      await manager.cancelDownload();
      return realRename(from, to);
    });

    await expect(download()).rejects.toThrow("Download interrupted by user");

    expect(events).not.toContain("complete");
    expect(leftovers()).toEqual([]);
  });

  it("installs when nobody cancels, and a late cancel finds nothing to stop", async () => {
    await expect(download()).resolves.toMatchObject({ success: true, downloaded: true });

    expect(events).toContain("complete");
    expect(leftovers()).toEqual([MODEL]);
    expect(fs.existsSync(path.join(tmpDir, MODEL, "tokens.txt"))).toBe(true);
    expect(await manager.cancelDownload()).toMatchObject({ success: false });
  });
});
