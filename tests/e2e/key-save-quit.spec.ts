import fs from "node:fs";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { catchInstance } from "./fixtures/app-drive";
import { expect, test } from "./fixtures/electron-app";
import { unlockTesterAccess } from "./fixtures/tester-access";

/**
 * A key survives a quit that comes right after it was entered.
 *
 * A key is saved once typing has settled (#216), so a quit can come first. The
 * app then saves it before it exits. The profile starts with no key, so the key
 * the next start reads can only come from that save.
 */

test.use({ appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" } });

const KEY = "sk-e2e-made-up-" + "q".repeat(35);

async function openKeyField(page: Page) {
  await unlockTesterAccess(page);
  await page.evaluate(() => {
    localStorage.setItem("useReasoningModel", "true");
    localStorage.setItem("reasoningModel", "gpt-5.6-luna");
    localStorage.removeItem("openaiApiKey");
  });
  await page.getByRole("button", { name: "AI Enhancement", exact: true }).click();
  return page.getByLabel("OpenAI API key");
}

const savedKey = (page: Page) => page.evaluate(() => window.electronAPI.getOpenAIKey());

/** Encrypting a key store takes this long, as on a slow PC, so a quit can outrun it. */
const slowEncryption = (app: ElectronApplication, ms = 1000) =>
  app.evaluate(({ safeStorage }, delay) => {
    const encrypt = safeStorage.encryptStringAsync.bind(safeStorage);
    safeStorage.encryptStringAsync = async (text: string) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return encrypt(text);
    };
  }, ms);

for (const speed of ["fast", "slow"]) {
  test(`a key pasted just before the app quits is there at the next start, ${speed} encryption`, async ({
    controlPanel: page,
    electronApp,
    relaunchElectronApp,
  }) => {
    const field = await openKeyField(page);
    expect(await savedKey(page)).toBe("");
    if (speed === "slow") await slowEncryption(electronApp);

    await field.fill(KEY);
    const next = await relaunchElectronApp();

    expect(await savedKey(next.controlPanel)).toBe(KEY);
  });
}

test("keys from a settings import are there at the next start", async ({
  controlPanel: page,
  electronApp,
  relaunchElectronApp,
}) => {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Data & Storage", exact: true }).click();
  await page.getByRole("checkbox", { name: "Allow importing API keys" }).check();
  await page.locator('input[type="file"]').setInputFiles({
    name: "settings.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        settings: { apiKeys: { openaiApiKey: KEY, groqApiKey: `${KEY}-groq` } },
      })
    ),
  });
  await slowEncryption(electronApp, 500);
  await page
    .getByRole("dialog", { name: "Import Settings", exact: true })
    .getByRole("button", { name: "Import", exact: true })
    .click();
  await expect(page.getByRole("dialog", { name: "Settings Imported", exact: true })).toBeVisible();
  const next = await relaunchElectronApp();

  expect(await savedKey(next.controlPanel)).toBe(KEY);
  expect(await next.controlPanel.evaluate(() => window.electronAPI.getGroqKey())).toBe(
    `${KEY}-groq`
  );
});

test("installing an update waits for a key that is not saved yet", async ({
  controlPanel: page,
  electronApp,
  userDataDir,
}) => {
  await catchInstance(electronApp, {
    key: "updates",
    modulePath: "src/updater.js",
    method: "getAppVersion",
  });
  await page.evaluate(() => window.electronAPI.getAppVersion());
  const field = await openKeyField(page);
  await slowEncryption(electronApp);

  await field.fill(KEY);
  // What the updater runs before it hands over to the installer, without the installer.
  await electronApp.evaluate(() =>
    (
      globalThis as unknown as {
        __ptE2eLive: { updates: { beforeQuitAndInstall: () => Promise<void> } };
      }
    ).__ptE2eLive.updates.beforeQuitAndInstall()
  );

  const store = fs.readFileSync(path.join(userDataDir, "keys.enc")).toString("base64");
  const onDisk = await electronApp.evaluate(
    async ({ safeStorage }, bytes) =>
      (await safeStorage.decryptStringAsync(Buffer.from(bytes, "base64"))).result,
    store
  );
  expect(onDisk).toContain(KEY);
});
