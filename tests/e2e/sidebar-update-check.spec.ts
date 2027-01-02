import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { evidenceDir } from "./fixtures/evidence";

/**
 * The update check in the sidebar footer. The updater itself is a stand-in: the
 * real one runs only in an installed copy and asks the live feed.
 */

test.use({ appEnv: { PRIVATETRANSCRIBE_OFFICIAL_BUILD: "1" } });

const INSTALLED = { automaticUpdatesAvailable: true, isDevelopment: false };

type Answer = "upToDate" | "available" | "failed";

async function stubUpdater(app: ElectronApplication, page: Page, runtime: object) {
  await app.evaluate(({ ipcMain }, status) => {
    const state = globalThis as unknown as { __answerCheck?: (answer: string) => void };
    for (const channel of ["get-update-status", "check-for-updates", "get-app-version"]) {
      ipcMain.removeHandler(channel);
    }
    ipcMain.handle("get-app-version", () => ({ version: "0.29.0", buildType: "installed" }));
    ipcMain.handle("get-update-status", () => ({
      updateAvailable: false,
      updateDownloaded: false,
      ...status,
    }));
    // Like src/updater.js: the event goes out first, then the answer.
    ipcMain.handle("check-for-updates", async (event) => {
      const answer = await new Promise<string>((resolve) => (state.__answerCheck = resolve));
      if (answer === "failed") {
        event.sender.send("update-error", new Error("net::ERR_INTERNET_DISCONNECTED"));
        throw new Error("net::ERR_INTERNET_DISCONNECTED");
      }
      if (answer === "available") {
        event.sender.send("update-available", { version: "0.30.0" });
        return { updateAvailable: true, version: "0.30.0" };
      }
      event.sender.send("update-not-available", {});
      return { updateAvailable: false, message: "You are running the latest version" };
    });
  }, runtime);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("v0.29.0", { exact: true })).toBeVisible();
}

const answer = (app: ElectronApplication, value: Answer) =>
  app.evaluate((_electron, result) => {
    (globalThis as unknown as { __answerCheck: (answer: string) => void }).__answerCheck(result);
  }, value);

async function shoot(page: Page, name: string) {
  const height = await page.evaluate(() => window.innerHeight);
  await page.screenshot({
    path: path.join(evidenceDir("sidebar-update-check"), `${name}.png`),
    clip: { x: 0, y: height - 260, width: 420, height: 260 },
  });
}

test("the sidebar checks for updates and answers in place", async ({
  controlPanel: page,
  electronApp,
}) => {
  await stubUpdater(electronApp, page, INSTALLED);
  const check = page.getByRole("button", { name: "Check for updates", exact: true });
  await expect(check).toBeVisible();
  await shoot(page, "1-idle");

  // From the keyboard, and the focus stays on the button through the answer.
  await check.focus();
  await page.keyboard.press("Enter");
  const checking = page.getByRole("button", { name: "Checking...", exact: true });
  await expect(checking).toBeFocused();
  await shoot(page, "2-checking");

  await answer(electronApp, "upToDate");
  const upToDate = page.getByRole("button", { name: "You're up to date", exact: true });
  await expect(upToDate).toBeFocused();
  await shoot(page, "3-up-to-date");

  // An old answer does not stay on screen.
  await expect(check).toBeVisible({ timeout: 15_000 });
});

test("a failed check says so in the sidebar only, and can be tried again", async ({
  controlPanel: page,
  electronApp,
}) => {
  await stubUpdater(electronApp, page, INSTALLED);
  // Settings opens a dialog for the shared update error, so it is the page where
  // a second message would show.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Check for updates", exact: true }).click();
  await answer(electronApp, "failed");

  const retry = page.getByRole("button", { name: "Couldn't check. Try again", exact: true });
  await expect(retry).toBeVisible();
  await shoot(page, "4-failed");
  await page.waitForTimeout(500);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByText("Update Error")).toHaveCount(0);

  await retry.click();
  await answer(electronApp, "available");
  await expect(page.getByText("Update available", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Download update", exact: true })).toBeVisible();
  await expect(retry).toHaveCount(0);
  await shoot(page, "5-update-available");
});

for (const [name, runtime] of [
  ["Linux, where the system updates the app", { isDevelopment: false, systemUpdates: true }],
  ["an unpacked copy", { isDevelopment: false, manualInstallRequired: true }],
] as const) {
  test(`only the version shows on ${name}`, async ({ controlPanel: page, electronApp }) => {
    await stubUpdater(electronApp, page, { automaticUpdatesAvailable: false, ...runtime });
    await page.waitForTimeout(500);
    await expect(page.getByRole("button", { name: "Check for updates" })).toHaveCount(0);
  });
}

test.describe("a copy built from source", () => {
  test.use({ appEnv: { PRIVATETRANSCRIBE_OFFICIAL_BUILD: "" } });

  test("only the version shows", async ({ controlPanel: page, electronApp }) => {
    await stubUpdater(electronApp, page, INSTALLED);
    await page.waitForTimeout(500);
    await expect(page.getByRole("button", { name: "Check for updates" })).toHaveCount(0);
  });
});
