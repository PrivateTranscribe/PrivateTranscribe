import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";

/**
 * Start at login on Linux is an XDG autostart entry the app writes itself
 * (#184). The fixture points XDG_CONFIG_HOME into the test's own profile, so
 * the entry lands there and the real home folder is never touched.
 */
test.skip(process.platform !== "linux", "XDG autostart is Linux only");

const realEntry = path.join(os.homedir(), ".config", "autostart", "privatetranscribe.desktop");

test("the Startup switch writes and removes the autostart entry", async ({
  controlPanel,
  userDataDir,
}) => {
  const entry = path.join(userDataDir, "xdg-config", "autostart", "privatetranscribe.desktop");
  const realBefore = fs.existsSync(realEntry) ? fs.readFileSync(realEntry, "utf8") : null;

  await controlPanel.getByRole("button", { name: "Settings", exact: true }).click();
  await controlPanel.getByRole("button", { name: "General", exact: true }).click();
  const toggle = controlPanel.getByRole("button", {
    name: "Launch PrivateTranscribe when you start your computer",
    exact: true,
  });
  await toggle.scrollIntoViewIfNeeded();
  await expect(toggle).toBeEnabled();

  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => fs.existsSync(entry)).toBe(true);
  const text = fs.readFileSync(entry, "utf8");
  expect(text).toMatch(/^Exec=.* --launch-at-login --startup-mode=tray$/m);

  // An entry the desktop switched off (GNOME Tweaks' Startup list) reads as off.
  fs.writeFileSync(
    entry,
    text.replace("X-GNOME-Autostart-enabled=true", "X-GNOME-Autostart-enabled=false")
  );
  expect(await controlPanel.evaluate(() => window.electronAPI.getAutoStartEnabled())).toBe(false);
  fs.writeFileSync(entry, text);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(() => fs.existsSync(entry)).toBe(false);

  const realAfter = fs.existsSync(realEntry) ? fs.readFileSync(realEntry, "utf8") : null;
  expect(realAfter).toBe(realBefore);
});
