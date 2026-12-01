import { expect, test } from "./fixtures/electron-app";

// The "Clear all" dialog named its destructive button "Confirm": the page asked
// for "Clear All" but never passed the label on to the dialog.

test("clearing the dictionary asks with a Clear All button and empties the list", async ({
  controlPanel: page,
}) => {
  await page.evaluate(() => {
    localStorage.setItem("customDictionary", JSON.stringify(["PrivateTranscribe", "Kubernetes"]));
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Dictionary", exact: true }).click();
  await expect(page.getByRole("button", { name: "Remove Kubernetes", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Clear all", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Clear dictionary?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Confirm", exact: true })).toHaveCount(0);

  await dialog.getByRole("button", { name: "Clear All", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove Kubernetes", exact: true })).toHaveCount(0);
  expect(
    JSON.parse((await page.evaluate(() => localStorage.getItem("customDictionary")))!)
  ).toEqual([]);
});
