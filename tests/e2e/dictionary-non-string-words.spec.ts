import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";

// A dictionary entry that is not text, from a hand-edited or older settings
// file, crashed the Dictionary page and with it the whole control panel.

async function openDictionary(page: Page) {
  await page.getByRole("button", { name: "Dictionary", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Dictionary" })).toBeVisible();
}

async function expectWordsShown(page: Page, words: string[]) {
  for (const word of words) {
    await expect(page.getByRole("button", { name: `Remove ${word}`, exact: true })).toBeVisible();
  }
  await expect(page.getByText("Something went wrong")).toHaveCount(0);
}

test("a stored dictionary with a non-text entry still opens and keeps the words", async ({
  controlPanel,
}) => {
  await controlPanel.evaluate(() => {
    localStorage.setItem(
      "customDictionary",
      JSON.stringify(["PrivateTranscribe", { word: "Kubernetes" }, 7, null, "Kubernetes"])
    );
  });
  await controlPanel.reload({ waitUntil: "domcontentloaded" });

  await openDictionary(controlPanel);
  await expectWordsShown(controlPanel, ["PrivateTranscribe", "Kubernetes"]);
});

test("an imported dictionary with a non-text entry saves only the words", async ({
  controlPanel,
}) => {
  await controlPanel.getByRole("button", { name: "Settings", exact: true }).click();
  await controlPanel.getByRole("button", { name: "Data & Storage", exact: true }).click();
  await controlPanel.locator('input[type="file"]').setInputFiles({
    name: "dictionary.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        settings: { customDictionary: ["PrivateTranscribe", { word: "x" }, 7, "Kubernetes"] },
      })
    ),
  });
  await controlPanel
    .getByRole("dialog", { name: "Import Settings", exact: true })
    .getByRole("button", { name: "Import", exact: true })
    .click();
  const done = controlPanel.getByRole("dialog", { name: /^Settings Imported/ });
  await expect(done).toBeVisible();
  await done.getByRole("button", { name: "OK", exact: true }).click();

  expect(
    JSON.parse((await controlPanel.evaluate(() => localStorage.getItem("customDictionary")))!)
  ).toEqual(["PrivateTranscribe", "Kubernetes"]);
  await openDictionary(controlPanel);
  await expectWordsShown(controlPanel, ["PrivateTranscribe", "Kubernetes"]);
});
