import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ParakeetManager = require("../../../src/helpers/parakeet.js");

/** Clear Cache in a temporary folder, never the developer's real models. */

let modelsDir: string;
let manager: any;

beforeEach(() => {
  modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-parakeet-models-"));
  manager = new ParakeetManager();
  manager.getModelsDir = () => modelsDir;
  manager.engine = { stop: vi.fn(async () => {}) };
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(modelsDir, { recursive: true, force: true });
});

function placeModel(name: string) {
  fs.mkdirSync(path.join(modelsDir, name));
  fs.writeFileSync(path.join(modelsDir, name, "encoder.int8.onnx"), Buffer.alloc(1024 * 1024));
}

describe("deleting every Parakeet model", () => {
  it("stops the engine first and reports what it freed", async () => {
    placeModel("model-a");
    await expect(manager.deleteAllParakeetModels()).resolves.toEqual({
      success: true,
      deleted_count: 1,
      freed_bytes: 1024 * 1024,
      freed_mb: 1,
    });
    expect(manager.engine.stop).toHaveBeenCalledOnce();
    expect(fs.readdirSync(modelsDir)).toEqual([]);
  });

  it("says which model it could not delete, and still deletes the others", async () => {
    placeModel("model-a");
    placeModel("model-b");
    const rm = fs.promises.rm;
    vi.spyOn(fs.promises, "rm").mockImplementation(async (dir, options) => {
      if (String(dir).endsWith("model-a")) throw new Error("EPERM: not permitted");
      return rm(dir, options);
    });

    await expect(manager.deleteAllParakeetModels()).resolves.toEqual({
      success: false,
      error: "Could not delete model-a (EPERM: not permitted)",
      deleted_count: 1,
      freed_bytes: 1024 * 1024,
      freed_mb: 1,
    });
    expect(fs.readdirSync(modelsDir)).toEqual(["model-a"]);
  });
});
