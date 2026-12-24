import path from "node:path";
import { expect, test } from "./fixtures/electron-app";
import { toggleDictation } from "./fixtures/app-drive";

test.use({
  fakeAudioCaptureFile: path.resolve("tests/fixtures/dictation/banana.wav"),
  seedWhisperModels: ["base"],
});

/**
 * While recording, the mic level changes every display frame. It used to be
 * state at the top of the overlay, so every frame re-rendered the whole
 * overlay, and every one of those renders measured the mic button's layout for
 * the menu position. Only the bars and the halo draw the level, so only they
 * may re-render (#160).
 *
 * The layout reads stand in for overlay renders: the menu position is the one
 * read an overlay render always makes.
 */
test("a recording redraws the meter without re-rendering the overlay", async ({
  electronApp,
  overlayWindow,
}) => {
  await overlayWindow.evaluate(() => {
    localStorage.setItem("autoPaste", "false");
    localStorage.setItem("copyToClipboard", "false");
    localStorage.setItem("audioFeedback", "false");
    localStorage.setItem("useReasoningModel", "false");
  });
  await overlayWindow.addInitScript(() => {
    const w = window as unknown as { __ptCost: { frames: number; rectReads: number } };
    w.__ptCost = { frames: 0, rectReads: 0 };
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) =>
      raf((time) => {
        w.__ptCost.frames += 1;
        callback(time);
      });
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      w.__ptCost.rectReads += 1;
      return rect.call(this);
    };
  });
  await overlayWindow.reload();
  await expect(overlayWindow.getByRole("button", { name: "Dictation overlay" })).toBeVisible();

  await toggleDictation(electronApp);
  const bars = overlayWindow.locator('div[style*="scaleY("]');
  await expect(bars).toHaveCount(5);
  // The meter has to be live before counting, or a frozen meter would pass.
  await expect
    .poll(async () =>
      Number((await bars.nth(2).getAttribute("style"))?.match(/scaleY\(([0-9.]+)\)/)?.[1])
    )
    .toBeGreaterThan(0.42);

  // A ring pulsing in the button's own colour and a blur behind an opaque button
  // cost about a fifth of a recording's CPU time, and nobody could see either (#174).
  const unseenWork = await overlayWindow.evaluate(() => {
    const button = document.querySelector('[aria-label="Dictation overlay"]')!;
    return {
      endless: button
        .getAnimations({ subtree: true })
        .filter((animation) => animation.effect?.getTiming().iterations === Infinity).length,
      blurred: [...button.querySelectorAll("*")].filter(
        (element) => getComputedStyle(element).backdropFilter !== "none"
      ).length,
    };
  });
  expect(unseenWork).toEqual({ endless: 0, blurred: 0 });

  const read = () =>
    overlayWindow.evaluate(() => ({
      ...(window as unknown as { __ptCost: { frames: number; rectReads: number } }).__ptCost,
    }));
  const styles = new Set<string>();
  const before = await read();
  for (let i = 0; i < 10; i++) {
    styles.add((await bars.nth(2).getAttribute("style"))!);
    await overlayWindow.waitForTimeout(100);
  }
  const after = await read();

  const frames = after.frames - before.frames;
  const rectReads = after.rectReads - before.rectReads;
  expect(frames, "the meter keeps drawing every frame").toBeGreaterThan(30);
  expect(styles.size, "the bars still move with the voice").toBeGreaterThan(3);
  expect(rectReads, "no overlay render per frame").toBeLessThan(5);

  await overlayWindow.keyboard.press("Escape");
  await expect(bars).toHaveCount(0);
});
