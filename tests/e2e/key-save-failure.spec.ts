import fs from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { catchInstance } from "./fixtures/app-drive";
import { expect, test } from "./fixtures/electron-app";
import { unlockTesterAccess } from "./fixtures/tester-access";

/**
 * A key that could not be written to keys.enc says so. Saving used to report
 * success whatever happened to the file, so the key worked until the app
 * closed and was then gone with no clue why.
 *
 * keys.enc is made unwritable after the app has started, so its write fails the
 * way a locked or full disk would.
 */

test.use({ appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" } });

/**
 * Off Windows the app replaces keys.enc, which a read-only file does not stop,
 * so a folder with something in it takes the file's place.
 */
function lockStore(storePath: string, locked: boolean) {
  if (process.platform === "win32") {
    fs.chmodSync(storePath, locked ? 0o444 : 0o666);
    return;
  }
  fs.rmSync(storePath, { recursive: true, force: true });
  if (locked) fs.mkdirSync(path.join(storePath, "taken"), { recursive: true });
}

const UNSAVED_KEY = "sk-e2e-made-up-unsaved";
// Set PT_PROOF_DIR to keep the screenshot for a pull request.
const proofDir = process.env.PT_PROOF_DIR;

/** AI Enhancement with OpenAI cleanup chosen and no key yet, so the key field shows. */
async function openOpenAIKeyField(page: Page) {
  await unlockTesterAccess(page);
  await page.evaluate(() => {
    localStorage.setItem("useReasoningModel", "true");
    localStorage.setItem("reasoningModel", "gpt-5.6-luna");
    localStorage.removeItem("openaiApiKey");
  });
  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  await expect(page.getByText("API key needed", { exact: true })).toBeVisible();
  return page.getByLabel("OpenAI API key");
}

test("a key typed one keystroke at a time saves without a notice", async ({
  controlPanel: page,
  userDataDir,
}) => {
  const storePath = path.join(userDataDir, "keys.enc");
  const writtenBefore = fs.existsSync(storePath) ? fs.statSync(storePath).mtimeMs : 0;
  const field = await openOpenAIKeyField(page);

  await field.pressSequentially("sk-e2e-made-up-saved");

  await expect
    .poll(() => (fs.existsSync(storePath) ? fs.statSync(storePath).mtimeMs : 0))
    .toBeGreaterThan(writtenBefore);
  expect(await page.evaluate(() => window.electronAPI.getOpenAIKey())).toBe("sk-e2e-made-up-saved");
  await page.waitForTimeout(500);
  await expect(page.getByText("Could not save the key", { exact: true })).toHaveCount(0);
  await expect(page.getByText("API key saved", { exact: true })).toBeVisible();
});

test("a key that cannot be written shows a notice and still works until the app closes", async ({
  controlPanel: page,
  electronApp,
  userDataDir,
}) => {
  const storePath = path.join(userDataDir, "keys.enc");
  const emptyStore = await electronApp.evaluate(async ({ safeStorage }) =>
    (await safeStorage.encryptStringAsync("{}")).toString("base64")
  );
  fs.writeFileSync(storePath, Buffer.from(emptyStore, "base64"));
  lockStore(storePath, true);

  try {
    const field = await openOpenAIKeyField(page);

    await field.fill(UNSAVED_KEY);

    const notice = page.getByText("Could not save the key", { exact: true });
    await notice.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
    if (proofDir) {
      fs.mkdirSync(proofDir, { recursive: true });
      await page.screenshot({
        path: path.join(proofDir, "key-save-failure.png"),
        animations: "disabled",
      });
    }
    await expect(notice).toBeVisible();
    await expect(
      page.getByText("It works until you close the app.", { exact: true })
    ).toBeVisible();
    expect(await page.evaluate(() => window.electronAPI.getOpenAIKey())).toBe(UNSAVED_KEY);
    // The card says so too, and never claims the key is saved.
    await expect(page.getByText("API key not saved", { exact: true })).toBeVisible();
    await expect(page.getByText("API key saved", { exact: true })).toHaveCount(0);

    // Once the disk takes the write, the next keystroke saves it and the card says so.
    lockStore(storePath, false);
    await field.press("End");
    await field.pressSequentially("x");
    await expect(page.getByText("API key saved", { exact: true })).toBeVisible();
    await expect(page.getByText("API key not saved", { exact: true })).toHaveCount(0);
  } finally {
    if (process.platform === "win32") fs.chmodSync(storePath, 0o666);
  }
});

test("a key saved without encryption says so, beside an older encrypted store", async ({
  controlPanel: page,
  electronApp,
  userDataDir,
}) => {
  const field = await openOpenAIKeyField(page);
  await field.fill("sk-e2e-made-up-encrypted");
  await expect(page.getByText("API key saved", { exact: true })).toBeVisible();
  const note = page.getByTestId("key-protection-note");
  await page.waitForTimeout(1500);
  if (process.platform === "win32") await expect(note).toHaveCount(0);

  // The state the app is in when Windows or the keyring can't encrypt at start.
  await catchInstance(electronApp, {
    key: "environment",
    modulePath: "src/helpers/environment.js",
    method: "getKeyProtection",
  });
  await page.evaluate(() => window.electronAPI.getKeyProtection?.());
  await electronApp.evaluate(() => {
    const live = (globalThis as unknown as { __ptE2eLive: Record<string, any> }).__ptE2eLive;
    live.environment._encryptionAvailable = false;
  });

  await field.fill("sk-e2e-made-up-plain");
  await expect(note).toHaveText(
    "This PC couldn't encrypt the key, so it is saved unencrypted in PrivateTranscribe's settings folder."
  );
  expect(fs.existsSync(path.join(userDataDir, "keys.enc"))).toBe(true);
  if (proofDir) {
    fs.mkdirSync(proofDir, { recursive: true });
    await page.screenshot({
      path: path.join(proofDir, "key-saved-unencrypted.png"),
      animations: "disabled",
    });
  }
});

test.describe("finishing setup", () => {
  test.use({ completeOnboarding: false });

  // Setup marked itself finished before it saved the keys. When that save
  // failed, the next launch skipped setup with the keys never written.
  test("is not marked finished when the keys cannot be saved", async ({
    controlPanel: page,
    electronApp,
  }) => {
    await electronApp.evaluate(({ ipcMain }) => {
      const g = globalThis as unknown as { __keySaveWorks: boolean };
      g.__keySaveWorks = false;
      ipcMain.removeHandler("save-all-keys-to-env");
      ipcMain.handle("save-all-keys-to-env", async () =>
        g.__keySaveWorks ? { success: true } : { success: false, error: "disk is read-only" }
      );
    });
    await page.evaluate(() => {
      localStorage.removeItem("onboardingCompleted");
      localStorage.setItem("onboardingCurrentStep", "5");
    });
    await page.reload({ waitUntil: "domcontentloaded" });

    const finish = page.getByRole("button", { name: "Start Dictating" });
    await finish.click();
    await expect(page.getByText("Failed to save API keys", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("onboardingCompleted"))).not.toBe("true");

    // Once the keys save, finishing works and marks setup done.
    await electronApp.evaluate(() => {
      (globalThis as unknown as { __keySaveWorks: boolean }).__keySaveWorks = true;
    });
    // The notice sits over the button until it is closed.
    const notice = page
      .locator("[data-overlay-toast]")
      .filter({ hasText: "Failed to save API keys" });
    await notice.getByRole("button", { name: "Close" }).click();
    await expect(notice).toHaveCount(0);
    await finish.click();
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("onboardingCompleted")))
      .toBe("true");
  });
});
