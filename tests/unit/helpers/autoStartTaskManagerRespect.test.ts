import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

// Guards the Windows regression where the app re-registered (and silently re-approved)
// its login item, so a user who disabled startup in Task Manager still got launched.
describe("auto-start respects the Windows Task Manager state", () => {
  const read = (...segments: string[]) =>
    fs.readFileSync(path.join(process.cwd(), ...segments), "utf8").replace(/\r\n/g, "\n");

  it("resolves the in-app toggle from what the OS will actually launch", () => {
    const source = read("src", "helpers", "ipcHandlers.js");

    expect(source).toContain("resolveAutoStartEnabled(loginSettings, process.platform)");
    // openAtLogin alone only reports the Run key, not the StartupApproved flag.
    expect(source).not.toContain("return loginSettings.openAtLogin");
    expect(source).not.toContain("return app.getLoginItemSettings().openAtLogin");
  });

  it("does not rewrite the login item when auto-start is off", () => {
    const source = read("src", "helpers", "ipcHandlers.js");

    expect(source).toMatch(
      /if \(wasEnabled && this\._canRegisterAutoStart\(\)\) \{\s*this\._writeLoginItem\(true, launchMode, true\);/
    );
    // Off Linux the writer is still Electron's login item, with the approval stated.
    expect(source).toContain(
      "app.setLoginItemSettings(this._buildAutoStartSetOptions(enabled, launchMode, startupApproved));"
    );
  });

  // A dev run started from a temp copy of the checkout must not write its app path into
  // the Run key: the directory is gone by the next login and Windows shows Electron's
  // "Unable to find Electron app" dialog on every boot.
  it("refuses to register auto-start from a temporary app path", () => {
    const source = read("src", "helpers", "ipcHandlers.js");

    expect(source).toContain("if (enabled && !this._canRegisterAutoStart()) {");
    expect(source).toContain("canRegisterAutoStart({");
  });

  // The Microsoft Store wants consent before an app changes a Windows setting
  // (policy 10.2.8). Up to 0.29.0 the first launch turned this on by itself. Now
  // setup asks, and only the user's own switch writes the entry.
  it("never turns start at login on by itself", () => {
    const source = read("main.js");

    expect(source).not.toContain("setLoginItemSettings");
    expect(source).not.toContain("setAutostartEnabled");
  });
});
