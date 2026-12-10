/**
 * The plain settings file in userData survives a restart, and a value the
 * user set in their own environment still beats a line in that file.
 *
 * dotenv 17 and later fill any config option the app leaves unset from
 * DOTENV_* variables, so DOTENV_OVERRIDE=true used to let the file overwrite
 * a variable the user had set. The app pins those options; this spec launches
 * with DOTENV_OVERRIDE=true to prove it.
 */

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";

test.use({ appEnv: { DOTENV_OVERRIDE: "true", PT_LOG_LEVEL: "info" } });

test("a saved setting loads after a restart and the user's own value still wins", async ({
  controlPanel,
  userDataDir,
  relaunchElectronApp,
}) => {
  const settingsFile = path.join(userDataDir, ".env");

  // Main writes the history limit to the settings file and reads it back from
  // there when it starts, before any window has told it a value.
  await controlPanel.evaluate(() => window.electronAPI.setHistoryLimit(123));
  await expect.poll(() => fs.readFileSync(settingsFile, "utf8")).toContain("HISTORY_LIMIT=123");

  const relaunched = await relaunchElectronApp({
    // The line the debug guide tells users to add by hand. The environment
    // the app starts in already sets PT_LOG_LEVEL=info, and that must win.
    whileClosed: () => {
      fs.appendFileSync(settingsFile, "PT_LOG_LEVEL=debug\n", "utf8");
    },
  });

  const env = await relaunched.electronApp.evaluate(() => ({
    historyLimit: process.env.HISTORY_LIMIT,
    logLevel: process.env.PT_LOG_LEVEL,
  }));
  expect(env).toEqual({ historyLimit: "123", logLevel: "info" });
});
