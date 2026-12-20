import { expect, test, type Page } from "./fixtures/electron-app";

/**
 * On a small screen the setup steps scroll. A step used to open as far down as
 * the last one was left, so Permissions hid the microphone's Allow above the
 * visible part, and Next stays off until it is pressed.
 */

test.use({
  completeOnboarding: false,
  appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" },
});

const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });

/** How far the step with this heading is scrolled, after moving it to its end if asked. */
const scrolled = (page: Page, name: string, toEnd = false) =>
  heading(page, name).evaluate((el, end) => {
    const area = el.closest(".overflow-y-auto")!;
    if (end) area.scrollTop = area.scrollHeight;
    return area.scrollTop;
  }, toEnd);

test("a setup step opens at its top after the last one was scrolled", async ({
  controlPanel: page,
}) => {
  // The Control Panel on a 1440x900 screen at 150%.
  await page.setViewportSize({ width: 890, height: 568 });
  await page.evaluate(() => localStorage.setItem("onboardingCurrentStep", "4"));
  await page.reload({ waitUntil: "domcontentloaded" });

  // Back is on at every step, so this needs no model, key or microphone.
  const back = page.getByRole("button", { name: "Back" });
  expect(await scrolled(page, "Start Dictation", true)).toBeGreaterThan(0);
  await back.click();
  expect(await scrolled(page, "Permissions")).toBe(0);
  await expect(
    page.getByTestId("onboarding-mic-card").getByRole("button", { name: "Allow" })
  ).toBeInViewport({ ratio: 1 });

  expect(await scrolled(page, "Permissions", true)).toBeGreaterThan(0);
  await back.click();
  expect(await scrolled(page, "Transcription Setup")).toBe(0);
});
