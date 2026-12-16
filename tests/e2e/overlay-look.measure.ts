import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";
import { toggleDictation } from "./fixtures/app-drive";

/**
 * Overlay screenshots for a before and after comparison: idle, recording
 * silence (the bars at rest, so two runs give the same pixels) and recording
 * speech. PT_SHOT_DIR says where they go.
 *
 *   PT_SHOT_DIR=<dir> PT_SHOT_MIC=silence npx playwright test --config playwright-measure.config.ts tests/e2e/overlay-look.measure.ts
 */

const MIC = process.env.PT_SHOT_MIC === "speech" ? "banana" : "silence";
const SHOT_DIR = process.env.PT_SHOT_DIR || path.resolve("test-results", "measure", "look");

test.use({
  fakeAudioCaptureFile: path.resolve(`tests/fixtures/dictation/${MIC}.wav`),
  seedWhisperModels: ["base"],
});

test("overlay look idle and recording", async ({ electronApp, overlayWindow }) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await overlayWindow.evaluate(() => {
    localStorage.setItem("autoPaste", "false");
    localStorage.setItem("copyToClipboard", "false");
    localStorage.setItem("audioFeedback", "false");
    localStorage.setItem("useReasoningModel", "false");
  });
  await overlayWindow.reload();
  const button = overlayWindow.getByRole("button", { name: "Dictation overlay" });
  await expect(button).toBeVisible();
  await overlayWindow.mouse.move(10, 10);
  await overlayWindow.waitForTimeout(800);
  await overlayWindow.screenshot({ path: path.join(SHOT_DIR, "idle.png") });

  await toggleDictation(electronApp);
  await expect(overlayWindow.locator('div[style*="scaleY("]')).toHaveCount(5);
  await overlayWindow.waitForTimeout(1500);
  // The ring pulses on a CSS animation; pause every animation at its start so
  // two runs capture the same frame.
  await overlayWindow.evaluate(() => {
    for (const animation of document.getAnimations()) {
      animation.pause();
      animation.currentTime = 0;
    }
  });
  await overlayWindow.waitForTimeout(200);
  await overlayWindow.screenshot({ path: path.join(SHOT_DIR, `recording-${MIC}.png`) });
  const barStyles = await overlayWindow
    .locator('div[style*="scaleY("]')
    .evaluateAll((bars) => bars.map((bar) => bar.getAttribute("style")));
  fs.writeFileSync(
    path.join(SHOT_DIR, `recording-${MIC}-bars.json`),
    JSON.stringify(barStyles, null, 2)
  );

  await overlayWindow.keyboard.press("Escape");
});
