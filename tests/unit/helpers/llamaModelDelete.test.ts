import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * llama-server keeps its GGUF file open, and Windows refuses to delete an open
 * file (EPERM). Deleting the local AI model in use went straight to unlink,
 * where Parakeet and Kokoro stop their engine first, so the delete failed or
 * left a server running on a model that was gone.
 */

const modelManager = require("../../../src/helpers/modelManagerBridge").default;
const registry = require("../../../src/models/modelRegistryData.json");

const models = registry.localProviders.flatMap((p: any) => p.models);
const [IN_USE, OTHER] = [models[0], models[1]];

let tmpDir: string;
let fileExistedAtStop: boolean[];

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-llama-delete-"));
  vi.spyOn(modelManager, "ensureInitialized").mockImplementation(() => {});
  vi.spyOn(modelManager, "ensureModelsDirExists").mockResolvedValue(undefined);
  modelManager.modelsDir = tmpDir;
  for (const model of [IN_USE, OTHER]) {
    fs.writeFileSync(path.join(tmpDir, model.fileName), "not really a model");
  }

  // The server runs on IN_USE. stop() records whether the file was still there.
  const server = modelManager.serverManager;
  server.modelPath = path.join(tmpDir, IN_USE.fileName);
  modelManager.currentServerModelId = IN_USE.id;
  fileExistedAtStop = [];
  vi.spyOn(server, "stop").mockImplementation(async () => {
    fileExistedAtStop.push(fs.existsSync(path.join(tmpDir, IN_USE.fileName)));
    server.modelPath = null;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  modelManager.serverManager.modelPath = null;
  modelManager.serverManager.startupPromise = null;
  modelManager.currentServerModelId = null;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("deleting a local AI model", () => {
  it("stops the llama-server running on it before the file is removed", async () => {
    await modelManager.deleteModel(IN_USE.id);

    expect(fileExistedAtStop).toEqual([true]);
    expect(fs.existsSync(path.join(tmpDir, IN_USE.fileName))).toBe(false);
    expect(modelManager.currentServerModelId).toBeNull();
  });

  it("stops a server that is still starting on it, after its start settles", async () => {
    modelManager.currentServerModelId = null;
    let finishStart!: () => void;
    modelManager.serverManager.startupPromise = new Promise<void>((resolve) => {
      finishStart = resolve;
    });

    const deleting = modelManager.deleteModel(IN_USE.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fileExistedAtStop).toEqual([]);
    finishStart();
    await deleting;

    expect(fileExistedAtStop).toEqual([true]);
  });

  it("leaves the server running when another model is deleted", async () => {
    await modelManager.deleteModel(OTHER.id);

    expect(fileExistedAtStop).toEqual([]);
    expect(modelManager.currentServerModelId).toBe(IN_USE.id);
    expect(fs.existsSync(path.join(tmpDir, OTHER.fileName))).toBe(false);
  });

  it("stops the server before Delete all removes the models folder", async () => {
    await modelManager.deleteAllModels();

    expect(fileExistedAtStop).toEqual([true]);
    expect(fs.existsSync(path.join(tmpDir, IN_USE.fileName))).toBe(false);
  });
});
