import path from "node:path";
import type { ElectronApplication } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import {
  configureLocalWhisperDictation,
  historyTexts,
  readPastes,
  recordingHalo,
  recordPastes,
  toggleDictation,
} from "./fixtures/app-drive";

/**
 * "Discard recording" in the overlay's menu throws the dictation away, for a
 * user on the mouse and for Linux, where Escape never reaches the overlay
 * (#233). A stand-in for the speech engine counts what it is asked to write
 * down, so a recording that was only hidden would be seen.
 */

test.use({
  fakeAudioCaptureFile: path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav"),
  seedWhisperModels: ["base"],
});

/** Longer than the clip, which is half silence, so every recording holds the words. */
const WHOLE_CLIP_MS = 6_500;

type Engine = { __ptHeard: number };

const standInForWhisper = (app: ElectronApplication) =>
  app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as Engine;
    g.__ptHeard = 0;
    ipcMain.removeHandler("transcribe-local-whisper");
    ipcMain.handle("transcribe-local-whisper", async () => {
      g.__ptHeard += 1;
      return { success: true, text: `Dictation number ${g.__ptHeard}.` };
    });
  });
const heard = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as Engine).__ptHeard);

test("the overlay menu discards a recording, and the next one is pasted", async ({
  electronApp,
  overlayWindow,
}) => {
  await configureLocalWhisperDictation(overlayWindow);
  await recordPastes(electronApp);
  await standInForWhisper(electronApp);
  const button = overlayWindow.getByRole("button", { name: "Dictation overlay" });
  const discard = overlayWindow.getByRole("button", { name: "Discard recording" });

  await button.click({ button: "right" });
  await expect(overlayWindow.getByRole("button", { name: "Hide overlay" })).toBeVisible();
  await expect(discard).toHaveCount(0);
  await button.click({ button: "right" });

  await toggleDictation(electronApp);
  await expect(recordingHalo(overlayWindow)).toHaveCount(1);
  await overlayWindow.waitForTimeout(WHOLE_CLIP_MS);
  await button.click({ button: "right" });
  await discard.click();
  await expect(recordingHalo(overlayWindow)).toHaveCount(0);
  await expect(discard).toHaveCount(0);

  // Longer than a discarded recorder may take to report its stop.
  await overlayWindow.waitForTimeout(2_000);
  expect(await heard(electronApp)).toBe(0);
  expect(await readPastes(electronApp)).toEqual([]);
  expect(await historyTexts(overlayWindow)).toEqual([]);

  await toggleDictation(electronApp);
  await expect(recordingHalo(overlayWindow)).toHaveCount(1);
  await overlayWindow.waitForTimeout(WHOLE_CLIP_MS);
  await toggleDictation(electronApp);
  await expect
    .poll(() => readPastes(electronApp))
    .toEqual([{ text: expect.stringContaining("Dictation number 1") }]);
  expect(await historyTexts(overlayWindow)).toHaveLength(1);
});
