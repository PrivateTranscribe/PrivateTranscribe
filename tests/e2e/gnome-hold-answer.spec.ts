import { expect, test } from "./fixtures/electron-app";

/**
 * The Dictation page shows GNOME's answer whenever it comes (#219).
 *
 * After a key change in Hold mode GNOME opens its Add Keyboard Shortcuts
 * window. Its answer can be saved after the page has its focus back, and the
 * page then said "Waiting for GNOME" until the user left it. The answer here
 * comes with no focus change at all.
 */

test.use({ appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" } });

type Answer = "waiting" | "declined" | "active";

test("a late answer from GNOME replaces the waiting note", async ({
  controlPanel: page,
  electronApp,
}) => {
  const gnomeSays = (answer: Answer) =>
    electronApp.evaluate(({ ipcMain }, said) => {
      ipcMain.removeHandler("get-hotkey-mode-info");
      ipcMain.handle("get-hotkey-mode-info", async () => ({
        isUsingGnome: false,
        gnomeHold: {
          probed: true,
          available: true,
          active: said === "active",
          declined: said === "declined",
          asking: said === "waiting",
        },
      }));
    }, answer);

  await gnomeSays("waiting");
  await page.evaluate(() => localStorage.setItem("activationMode", "push"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Dictation", exact: true }).click();
  const note = page.getByTestId("gnome-hold-note");
  await expect(note).toContainText("Waiting for GNOME");
  // Past the re-read that follows a mode change, so only waiting can find it.
  await page.waitForTimeout(2500);

  await gnomeSays("declined");
  await expect(note).toContainText("Tap only for now");
  await expect(note.getByRole("button", { name: "Ask GNOME again" })).toBeVisible();
});

test("the waiting note goes away once GNOME allows the key", async ({
  controlPanel: page,
  electronApp,
}) => {
  await electronApp.evaluate(({ ipcMain }) => {
    let reads = 0;
    ipcMain.removeHandler("get-hotkey-mode-info");
    ipcMain.handle("get-hotkey-mode-info", async () => ({
      isUsingGnome: false,
      gnomeHold: { probed: true, available: true, active: ++reads > 4 },
    }));
  });
  await page.evaluate(() => localStorage.setItem("activationMode", "push"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Dictation", exact: true }).click();
  const note = page.getByTestId("gnome-hold-note");
  await expect(note).toContainText("Waiting for GNOME");
  await expect(note).toBeHidden();
});
