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

  it("keeps the first-run default from overruling an existing user decision", () => {
    const source = read("main.js");

    expect(source).toContain("getAutoStartApprovalState");
    expect(source).toContain("} else if (existingApproval === null) {");
  });

  // Every copy of the app writes the same Run value name. A packaged test build started
  // with a fresh profile took login away from the installed app on 2026-10-19.
  it("keeps the first-run default off another copy's Run value", () => {
    const source = read("main.js");

    expect(source).toContain(
      "findOtherRunValueOwner({ execPath: process.execPath, valueName: APP_ID })"
    );
    expect(source).toMatch(/let defaultApplied = true;\s*if \(otherRunValueOwner\) \{/);
  });

  // Dev runs launch node_modules/electron/dist/electron.exe against the checkout. Letting
  // the first-run default register that path makes Windows start the dev copy at login,
  // and burns the shared marker file so the real install never registers itself.
  it("skips the first-run default outside packaged builds", () => {
    const source = read("main.js");

    expect(source).toMatch(/if \(\s*app\.isPackaged &&[^{]*!fs\.existsSync\(flagPath\)\s*\) \{/);
    expect(source).not.toContain("if (!fs.existsSync(flagPath)) {");
  });

  // PT_E2E_EXECUTABLE runs the specs against a packaged build with a throwaway profile,
  // which is a first run every time. Without the switch each release check rewrote the
  // developer's own Run entry to point at the test build.
  it("lets an e2e run skip the first-run default", () => {
    const main = read("main.js");
    const fixture = read("tests", "e2e", "fixtures", "electron-app.ts");
    const flag = "PRIVATETRANSCRIBE_DIAG_DISABLE_FIRST_RUN_AUTO_START";

    expect(main.replace(/\s+/g, " ")).toContain(
      `if ( app.isPackaged && !isDiagFlagEnabled("${flag}") && !fs.existsSync(flagPath) ) {`
    );
    const defaults = fixture.slice(
      fixture.indexOf("const DEFAULT_DIAG_FLAGS"),
      fixture.indexOf("};", fixture.indexOf("const DEFAULT_DIAG_FLAGS"))
    );
    expect(defaults).toContain(`${flag}: "1"`);
  });
});
