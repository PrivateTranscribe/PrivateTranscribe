import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { catchInstance, endLeftoverEngines, installAppRequire } from "./fixtures/app-drive";

/**
 * llama-server keeps its model file open, and Windows refuses to delete an
 * open file. Deleting the local AI model that was loaded failed with EPERM, or
 * left the server running on a file that was gone. The real llama-server
 * loads a copy of this PC's model in a throwaway home, then the model is
 * deleted the way the model picker deletes it.
 */

const localId = "qwen3.8-2b-distill-q4_k_m";
const MODEL_FILE = "Qwen3.8-2B-Q4_K_M.gguf";
const modelOnThisPc = path.join(os.homedir(), ".cache", "PrivateTranscribe", "models", MODEL_FILE);

test.use({ useThrowawayHome: true });

type Live = { __ptE2eLive: Record<string, any>; __ptE2eRequire: (p: string) => any };

const engine = (electronApp: ElectronApplication) =>
  electronApp.evaluate(() => {
    const server = (globalThis as unknown as Live).__ptE2eLive.llamaServer;
    return { pid: (server?.process?.pid ?? null) as number | null, ready: !!server?.ready };
  });

const pids: Array<number | null> = [];
test.afterEach(async ({ electronApp }) => {
  pids.push((await engine(electronApp).catch(() => null))?.pid ?? null);
  endLeftoverEngines(pids.splice(0));
});

test("deleting the local AI model in use shuts its server down and removes the file", async ({
  controlPanel: page,
  electronApp,
  fakeHomeDir,
}) => {
  test.setTimeout(180_000);
  if (!fakeHomeDir) throw new Error("this test needs a throwaway home");
  expect(
    fs.existsSync(modelOnThisPc),
    `the local AI model is not on this machine. Download "${localId}" in the app first. Missing: ${modelOnThisPc}`
  ).toBe(true);

  const modelsDir = path.join(fakeHomeDir, ".cache", "PrivateTranscribe", "models");
  const modelCopy = path.join(modelsDir, MODEL_FILE);
  fs.mkdirSync(modelsDir, { recursive: true });
  // A copy, never a link: the delete must not reach this PC's own model.
  fs.copyFileSync(modelOnThisPc, modelCopy);

  await installAppRequire(electronApp);
  await catchInstance(electronApp, {
    key: "llamaServer",
    modulePath: "src/helpers/llamaServer.js",
    method: "start",
  });
  const warmed = await electronApp.evaluate(async (_electron, modelId) => {
    const g = globalThis as unknown as Live;
    const manager = g.__ptE2eRequire("src/helpers/modelManagerBridge.js").default;
    return manager.prewarmServer(modelId);
  }, localId);
  expect(warmed, "llama-server did not start; run npm run download:llama-server").toBe(true);
  const running = await engine(electronApp);
  expect(running.ready).toBe(true);
  pids.push(running.pid);

  const result = await page.evaluate((id) => window.electronAPI.modelDelete(id), localId);

  expect(result).toMatchObject({ success: true });
  expect(fs.existsSync(modelCopy)).toBe(false);
  expect((await engine(electronApp)).pid).toBeNull();
});
