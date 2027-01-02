import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const autostart = require("../../../src/helpers/linuxAutoStart");

/**
 * Linux starts the app at login from an XDG autostart entry the app writes
 * itself (#184). Every test runs against a temporary XDG_CONFIG_HOME, never
 * the real home folder.
 */
let configHome: string;
let options: { env: Record<string, string>; homedir: string };

beforeEach(() => {
  configHome = fs.mkdtempSync(path.join(os.tmpdir(), "pt-autostart-"));
  options = { env: { XDG_CONFIG_HOME: configHome }, homedir: "/nonexistent-home" };
});

afterEach(() => {
  fs.rmSync(configHome, { recursive: true, force: true });
});

describe("Linux autostart entry", () => {
  test("lives in XDG_CONFIG_HOME/autostart, else ~/.config/autostart", () => {
    expect(autostart.autostartEntryPath(options)).toBe(
      path.join(configHome, "autostart", "privatetranscribe.desktop")
    );
    expect(autostart.autostartEntryPath({ env: {}, homedir: "/home/u" })).toBe(
      path.join("/home/u", ".config", "autostart", "privatetranscribe.desktop")
    );
  });

  test("turning it on writes an entry that starts the app in the chosen mode", () => {
    expect(autostart.isAutostartEnabled(options)).toBe(false);
    const on = autostart.setAutostartEnabled(true, {
      ...options,
      launchMode: "minimized",
      command: ["/opt/PrivateTranscribe/privatetranscribe"],
    });
    expect(on).toBe(true);
    const text = fs.readFileSync(autostart.autostartEntryPath(options), "utf8");
    expect(text).toContain(
      "Exec=/opt/PrivateTranscribe/privatetranscribe --launch-at-login --startup-mode=minimized"
    );
    expect(text).toContain("Type=Application");
  });

  // Removing the package leaves the entry behind in the home folder (#222).
  test("the entry is skipped when the app is no longer installed", () => {
    const tryExec = (command: string[]) =>
      autostart
        .buildAutostartEntry({ command, launchMode: "tray" })
        .split("\n")
        .find((line: string) => line.startsWith("TryExec="));
    expect(tryExec(["/opt/PrivateTranscribe/privatetranscribe"])).toBe(
      "TryExec=/opt/PrivateTranscribe/privatetranscribe"
    );
    // A plain path, unlike Exec, which is a command line with quotes.
    expect(tryExec(["/home/u/My Apps/Private$Transcribe.AppImage"])).toBe(
      "TryExec=/home/u/My Apps/Private$Transcribe.AppImage"
    );
    expect(tryExec(["/e/electron", "/src/app"])).toBe("TryExec=/e/electron");
  });

  test("turning it off removes the entry", () => {
    autostart.setAutostartEnabled(true, { ...options, launchMode: "tray", command: ["/x"] });
    expect(autostart.setAutostartEnabled(false, options)).toBe(false);
    expect(fs.existsSync(autostart.autostartEntryPath(options))).toBe(false);
  });

  test("an entry the desktop switched off reads as off", () => {
    autostart.setAutostartEnabled(true, { ...options, launchMode: "tray", command: ["/x"] });
    const file = autostart.autostartEntryPath(options);
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(
      file,
      text.replace("X-GNOME-Autostart-enabled=true", "X-GNOME-Autostart-enabled=false")
    );
    expect(autostart.isAutostartEnabled(options)).toBe(false);
    fs.writeFileSync(file, `${text}Hidden=true\n`);
    expect(autostart.isAutostartEnabled(options)).toBe(false);
  });

  test("an AppImage registers the AppImage file, not its mount point", () => {
    expect(
      autostart.launchCommand({
        execPath: "/tmp/.mount_PrivatXYZ/privatetranscribe",
        env: { APPIMAGE: "/home/u/Apps/PrivateTranscribe.AppImage" },
      })
    ).toEqual(["/home/u/Apps/PrivateTranscribe.AppImage"]);
    expect(
      autostart.launchCommand({ execPath: "/opt/PrivateTranscribe/privatetranscribe", env: {} })
    ).toEqual(["/opt/PrivateTranscribe/privatetranscribe"]);
    expect(
      autostart.launchCommand({
        execPath: "/e/electron",
        env: {},
        isPackaged: false,
        appPath: "/src/app",
      })
    ).toEqual(["/e/electron", "/src/app"]);
  });

  test("a packaged build registers the launcher, not the binary behind it", () => {
    // The launcher picks XWayland on GNOME; the binary alone can't paste there.
    const launcher = "/opt/PrivateTranscribe/privatetranscribe";
    expect(
      autostart.launchCommand({
        execPath: `${launcher}-app`,
        env: {},
        exists: (file: string) => file === launcher,
      })
    ).toEqual([launcher]);
    expect(
      autostart.launchCommand({ execPath: `${launcher}-app`, env: {}, exists: () => false })
    ).toEqual([`${launcher}-app`]);
  });

  test("paths with spaces are quoted the way the Desktop Entry spec asks", () => {
    const text = autostart.buildAutostartEntry({
      command: ["/home/u/My Apps/Private$Transcribe.AppImage"],
      launchMode: "tray",
    });
    expect(text).toContain(
      'Exec="/home/u/My Apps/Private\\$Transcribe.AppImage" --launch-at-login'
    );
  });
});
