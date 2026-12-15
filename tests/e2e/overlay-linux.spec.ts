import { expect, test } from "./fixtures/electron-app";

/**
 * On Linux the overlay is a window the desktop does not manage (#218).
 *
 * Ubuntu Dock focuses the first window GNOME lists for an app before it would
 * start it, so after a hidden start at login a dock click went to the invisible
 * overlay. Such a window also never has the focus, so its menu gets no blur
 * when the user clicks in another app, and closes when the mouse has left.
 */

test.skip(process.platform !== "linux", "Linux window behaviour");

test("the overlay never takes the focus", async ({ electronApp, overlayWindow: _overlay }) => {
  const focusable = await electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()
      .find((win) => !win.webContents.getURL().includes("panel=true"))!
      .isFocusable()
  );
  expect(focusable).toBe(false);
});

test("the overlay's menu closes once the mouse has left it", async ({ overlayWindow: page }) => {
  const mic = page.getByRole("button", { name: "Dictation overlay" });
  const item = page.getByText("Hide overlay", { exact: true });
  const mouse = (type: "mouseleave" | "mouseenter") =>
    page.evaluate((name) => document.documentElement.dispatchEvent(new MouseEvent(name)), type);

  await mic.dispatchEvent("contextmenu");
  await expect(item).toBeVisible();
  // No key reaches the overlay, so the menu names no shortcut for it.
  await expect(page.getByText("Paste last transcript", { exact: true })).toBeVisible();
  await expect(page.getByText("alt + shift + z")).toHaveCount(0);

  // Off and back on within a moment: the menu stays.
  await mouse("mouseleave");
  await mouse("mouseenter");
  await page.waitForTimeout(1000);
  await expect(item).toBeVisible();

  await mouse("mouseleave");
  await expect(item).toBeHidden();
});
