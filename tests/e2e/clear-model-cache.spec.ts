import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";

/**
 * A Parakeet model could only be deleted while Parakeet was the chosen engine,
 * and a PC too slow for it switches back to Whisper first, so 680 MB stayed on
 * disk (#249). Clear Cache in Settings now deletes the models of both engines.
 */
test.use({ useThrowawayHome: true, seedWhisperModels: ["base"] });

test("Clear Cache deletes the Parakeet model while Whisper is the engine", async ({
  controlPanel,
  fakeHomeDir,
}) => {
  const cache = path.join(fakeHomeDir!, ".cache", "PrivateTranscribe");
  const whisperModel = path.join(cache, "whisper-models", "ggml-base.bin");
  const parakeetModel = path.join(cache, "parakeet-models", "parakeet-tdt-0.6b-v3");
  fs.mkdirSync(parakeetModel, { recursive: true });
  fs.writeFileSync(path.join(parakeetModel, "encoder.int8.onnx"), "stand-in");
  expect(fs.existsSync(whisperModel)).toBe(true);

  // This deletes models, so be sure the app looks in the throwaway home.
  const dirs = await controlPanel.evaluate(async () => {
    const api = (window as any).electronAPI;
    return [
      (await api.listWhisperModels()).cache_dir,
      (await api.listParakeetModels()).cache_dir,
    ] as string[];
  });
  for (const dir of dirs) expect(path.resolve(dir).startsWith(path.resolve(cache))).toBe(true);

  await controlPanel.getByRole("button", { name: "Settings", exact: true }).click();
  await controlPanel.getByPlaceholder(/Search settings/).fill("Model cache");
  await controlPanel.getByRole("option", { name: /Model cache/ }).click();
  await controlPanel.getByRole("button", { name: "Clear Cache" }).click();
  await expect(controlPanel.getByText(/all downloaded Whisper and Parakeet models/)).toBeVisible();
  await controlPanel.getByRole("button", { name: "Delete Models" }).click();

  await expect(controlPanel.getByText("Models Removed")).toBeVisible();
  expect(fs.existsSync(parakeetModel)).toBe(false);
  expect(fs.existsSync(whisperModel)).toBe(false);
});
