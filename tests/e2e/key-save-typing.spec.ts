import { expect, test } from "./fixtures/electron-app";
import { unlockTesterAccess } from "./fixtures/tester-access";

/**
 * A key is saved once typing has settled, never on its first keystroke (#216).
 *
 * On a GNOME session with no keyring, the first save opens "Choose password for
 * new keyring". Saving on every keystroke put that window in the middle of the
 * key, and the rest of it went into GNOME's password field. The save handler
 * here answers only when told to, as the keyring does.
 */

test.use({ appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" } });

type Keyring = { asked: string[]; answer: () => void };
const KEY = "sk-e2e-made-up-" + "k".repeat(35);

test("a typed key is saved whole, once, and the field waits for the keyring", async ({
  controlPanel: page,
  electronApp,
}) => {
  await electronApp.evaluate(({ ipcMain }) => {
    const keyring = { asked: [] as string[], answer: () => {} };
    (globalThis as unknown as { __keyring: Keyring }).__keyring = keyring;
    ipcMain.removeHandler("save-openai-key");
    ipcMain.handle("save-openai-key", async (_event, key: string) => {
      keyring.asked.push(key);
      await new Promise<void>((resolve) => (keyring.answer = resolve));
      return { success: true };
    });
  });
  const asked = () =>
    electronApp.evaluate(() => (globalThis as unknown as { __keyring: Keyring }).__keyring.asked);

  await unlockTesterAccess(page);
  await page.evaluate(() => {
    localStorage.setItem("useReasoningModel", "true");
    localStorage.setItem("reasoningModel", "gpt-5.6-luna");
    localStorage.removeItem("openaiApiKey");
  });
  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  const field = page.getByLabel("OpenAI API key");

  await field.pressSequentially(KEY, { delay: 20 });
  expect(await asked()).toEqual([]);
  await expect(page.getByText("Saving API key…", { exact: true })).toBeVisible();

  await field.press("Enter");
  await expect.poll(asked).toEqual([KEY]);

  // The keyring has not answered: nothing claims the key is saved.
  const waiting = page.getByText("Waiting for the keyring…", { exact: true });
  if (process.platform === "linux") await expect(waiting).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page.getByText("API key saved", { exact: true })).toHaveCount(0);

  await electronApp.evaluate(() =>
    (globalThis as unknown as { __keyring: Keyring }).__keyring.answer()
  );
  await expect(page.getByText("API key saved", { exact: true })).toBeVisible();
  await expect(waiting).toHaveCount(0);
  await expect(field).toHaveValue(KEY);
  expect(await asked()).toEqual([KEY]);
});
