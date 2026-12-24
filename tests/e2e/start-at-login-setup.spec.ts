import { expect, test } from "./fixtures/electron-app";

/**
 * Setup asks whether the app should start with the computer, and only a yes
 * turns it on. The write itself is faked, so no run touches this PC's own
 * startup entry; the real one is covered by start-at-login-linux.spec.ts.
 */
test.use({
  completeOnboarding: false,
  appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" },
});

test("setup asks before it starts the app with the computer", async ({
  electronApp,
  controlPanel: page,
}) => {
  await electronApp.evaluate(({ ipcMain }) => {
    const store = globalThis as unknown as { __asked: boolean[] };
    store.__asked = [];
    ipcMain.removeHandler("set-auto-start-enabled");
    ipcMain.handle("set-auto-start-enabled", (_event, enabled: boolean) => {
      store.__asked.push(enabled);
      return { success: true, enabled };
    });
  });
  const asked = () =>
    electronApp.evaluate(() => (globalThis as unknown as { __asked: boolean[] }).__asked);

  await page.evaluate(() => localStorage.setItem("onboardingCurrentStep", "4"));
  await page.reload({ waitUntil: "domcontentloaded" });

  const question = page.getByRole("button", {
    name: "Launch PrivateTranscribe when you start your computer?",
    exact: true,
  });
  await expect(question).toBeEnabled();
  await expect(question).toHaveAttribute("aria-pressed", "false");
  expect(await asked()).toEqual([]);

  await question.click();
  await expect(question).toHaveAttribute("aria-pressed", "true");
  expect(await asked()).toEqual([true]);
});
