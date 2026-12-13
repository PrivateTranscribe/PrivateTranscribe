import { expect, test } from "./fixtures/electron-app";

/**
 * Linux has no listener that sees the dictation key go up, so Hold and Both
 * cannot work there (#194). The app offers Tap only, and a Hold or Both saved
 * earlier, or the Both default of a new install, reads as Tap.
 */
test.skip(process.platform !== "linux", "Hold and Both are hidden on Linux only");

test("Dictation offers no Hold or Both and reads a saved Hold as Tap", async ({
  controlPanel: page,
}) => {
  await page.evaluate(() => localStorage.setItem("activationMode", "push"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Dictation", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Controls", exact: true })).toBeVisible();

  await expect(page.getByText("Activation Mode", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Hold", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Both", exact: true })).toHaveCount(0);
});

test.describe("onboarding", () => {
  test.use({ completeOnboarding: false });

  test("the hotkey step describes Tap", async ({ controlPanel: page }) => {
    await page.evaluate(() => {
      localStorage.setItem("activationMode", "tapHold");
      localStorage.setItem("onboardingCurrentStep", "4");
    });
    await page.reload({ waitUntil: "domcontentloaded" });

    await expect(page.getByText(/to start\/stop$/)).toBeVisible();
    await expect(page.getByText("Style", { exact: true })).toHaveCount(0);
    await expect(page.getByText(/Tap or hold/)).toHaveCount(0);
  });
});
