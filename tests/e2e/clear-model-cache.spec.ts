import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";

/**
 * A Parakeet model could only be deleted while Parakeet was the chosen engine,
 * and a PC too slow for it switches back to Whisper first, so 680 MB stayed on
 * disk (#249). Clear Cache in Settings now deletes the models of both engines.
 */
test.use({ useThrowawayHome: true, seedWhisperModels: ["base"] });

/** A Whisper and a Parakeet model in the throwaway home, as the app stores them. */
async function seedModels(page: Page, home: string) {
  const cache = path.join(home, ".cache", "PrivateTranscribe");
  const whisperModel = path.join(cache, "whisper-models", "ggml-base.bin");
  const parakeetModel = path.join(cache, "parakeet-models", "parakeet-tdt-0.6b-v3");
  fs.mkdirSync(parakeetModel, { recursive: true });
  for (const file of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
    fs.writeFileSync(path.join(parakeetModel, file), "stand-in");
  }
  expect(fs.existsSync(whisperModel)).toBe(true);

  // These tests delete models, so be sure the app looks in the throwaway home.
  const dirs = await page.evaluate(async () => {
    const api = (window as any).electronAPI;
    return [
      (await api.listWhisperModels()).cache_dir,
      (await api.listParakeetModels()).cache_dir,
    ] as string[];
  });
  for (const dir of dirs) expect(path.resolve(dir).startsWith(path.resolve(cache))).toBe(true);
  return { whisperModel, parakeetModel };
}

async function clearCache(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByPlaceholder(/Search settings/).fill("Model cache");
  await page.getByRole("option", { name: /Model cache/ }).click();
  await expect(
    page.getByText(/^Whisper and Parakeet models in .*PrivateTranscribe$/)
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear Cache" }).click();
  await expect(page.getByText(/all downloaded Whisper and Parakeet models/)).toBeVisible();
  await page.getByRole("button", { name: "Delete Models" }).click();
  await expect(page.getByText("Models Removed")).toBeVisible();
}

test("Clear Cache deletes the Parakeet model while Whisper is the engine", async ({
  controlPanel,
  fakeHomeDir,
}) => {
  const { whisperModel, parakeetModel } = await seedModels(controlPanel, fakeHomeDir!);
  await clearCache(controlPanel);
  expect(fs.existsSync(parakeetModel)).toBe(false);
  expect(fs.existsSync(whisperModel)).toBe(false);
});

test("after Clear Cache the Dictation page offers to download Parakeet again", async ({
  controlPanel,
  fakeHomeDir,
}) => {
  await seedModels(controlPanel, fakeHomeDir!);
  await controlPanel.evaluate(() => {
    localStorage.setItem("useLocalWhisper", "true");
    localStorage.setItem("localTranscriptionProvider", "nvidia");
    localStorage.setItem("parakeetEngineV2", "1");
    localStorage.setItem(
      "parakeetSpeedTest",
      JSON.stringify({ success: true, decodeMs: 220, audioSec: 10, passed: true })
    );
  });
  await controlPanel.reload({ waitUntil: "domcontentloaded" });

  const dictation = controlPanel.getByRole("button", { name: "Dictation", exact: true });
  const download = controlPanel
    .getByTestId("parakeet-panel")
    .getByRole("button", { name: "Download" });
  await dictation.click();
  await expect(controlPanel.getByTestId("parakeet-panel")).toBeVisible();
  await expect(download).toHaveCount(0);

  await clearCache(controlPanel);
  await controlPanel.getByRole("button", { name: "OK", exact: true }).click();
  await dictation.click();
  await expect(download).toBeVisible();
});
