import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { enableBetaFeatures } from "./fixtures/tester-access";

/**
 * The main process answers a correction it could not save or delete with
 * { success: false }, not a throw. The Correction Memory page read only
 * throws, so a failed save cleared the fields as if it had worked, and a
 * failed delete took the row off the list until the next reload.
 */

/** Each channel answers as the main process does when its write throws. */
async function failWrites(electronApp: ElectronApplication, errors: Record<string, string>) {
  await electronApp.evaluate(({ ipcMain }, byChannel) => {
    for (const [name, error] of Object.entries(byChannel)) {
      ipcMain.removeHandler(name);
      ipcMain.handle(name, () => ({ success: false, error }));
    }
  }, errors);
}

async function openWithOneCorrection(page: Page) {
  await enableBetaFeatures(page);
  await page.getByRole("button", { name: "Dictionary", exact: true }).click();
  await page.locator("summary").filter({ hasText: "Correction Memory" }).click();
  await page.getByPlaceholder("Source word - e.g. cloud").fill("cloud");
  await page.getByPlaceholder("Replacement word - e.g. Claude").fill("Claude");
  await page.getByRole("button", { name: "Add correction", exact: true }).click();
  await expect(page.getByPlaceholder("Source word - e.g. cloud")).toHaveValue("");
  await expect(page.getByText("1 entry", { exact: true })).toBeVisible();
}

test("a correction the app could not save says so and keeps the words", async ({
  electronApp,
  controlPanel: page,
}) => {
  await openWithOneCorrection(page);
  await failWrites(electronApp, {
    "db-confirm-correction": "Saving failed: the database is locked.",
  });

  const source = page.getByPlaceholder("Source word - e.g. cloud");
  const target = page.getByPlaceholder("Replacement word - e.g. Claude");
  await source.fill("teh");
  await target.fill("the");
  await page.getByRole("button", { name: "Add correction", exact: true }).click();
  await expect(page.getByText("Saving failed: the database is locked.")).toBeVisible();
  // The words stay, so the user can try again.
  await expect(source).toHaveValue("teh");
  await expect(target).toHaveValue("the");
});

test("a correction the app could not delete says so and stays in the list", async ({
  electronApp,
  controlPanel: page,
}) => {
  await openWithOneCorrection(page);
  await failWrites(electronApp, {
    "db-delete-correction": "Deleting failed: the database is locked.",
  });

  await page.getByTitle("Remove correction").click();
  await expect(page.getByText("Deleting failed: the database is locked.")).toBeVisible();
  await expect(page.getByText("1 entry", { exact: true })).toBeVisible();
});
