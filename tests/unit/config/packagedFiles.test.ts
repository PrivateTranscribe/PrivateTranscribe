import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const repoRoot = resolve(__dirname, "../../..");
const config = JSON.parse(readFileSync(resolve(repoRoot, "electron-builder.json"), "utf8"));

const PLATFORM_SECTIONS = ["win", "nsis", "appx", "portable", "mac", "dmg", "mas", "linux"];

/**
 * electron-builder replaces the top-level `files` with a platform section's
 * `files`, and a list of exclusions only gets "**\/*" put in front of it. A
 * `win.files` holding one exclusion therefore packed the whole repository into
 * app.asar from 0.25.0 to 0.26.1. The Read Aloud workers then resolved to a
 * path inside app.asar that PowerShell cannot open, and the shortcut read the
 * old clipboard instead of the selection.
 */
describe("files packed into app.asar", () => {
  test("no platform section carries its own files list", () => {
    const withFiles = PLATFORM_SECTIONS.filter((name) => config[name]?.files !== undefined);
    expect(withFiles).toEqual([]);
  });

  test("the top-level list names what ships instead of excluding from everything", () => {
    const included = (config.files as string[]).filter((pattern) => !pattern.startsWith("!"));
    expect(included).toContain("main.js");
    expect(included).toContain("src/helpers/**/*");
    expect(included.some((pattern) => pattern.startsWith("**"))).toBe(false);
  });

  /**
   * better-sqlite3 loads `prebuilds/<platform>-<arch>.node`. Excluding every
   * Linux prebuild kept the Windows package small but stopped the AppImage and
   * deb at a startup error (#181). The rule keeps only the build platform's
   * prebuilds, both architectures, as the Windows package always did.
   * `${platform}` is the build machine's platform, which is the target here,
   * since the native modules are built on the platform they ship for.
   */
  const SQLITE_PREBUILDS = [
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "linuxmusl-arm64",
    "linuxmusl-x64",
    "win32-arm64",
    "win32-x64",
  ];

  function keptSqlitePrebuilds(platform: string) {
    const rule = (config.files as string[]).find((pattern) =>
      pattern.includes("better-sqlite3/prebuilds/")
    );
    expect(rule).toBeDefined();
    const pattern = rule!.slice(1).replace("${platform}", platform);
    // The minimatch electron-builder itself matches files with.
    const builderRequire = createRequire(require.resolve("app-builder-lib/out/fileMatcher.js"));
    const { Minimatch } = builderRequire("minimatch");
    const excluded = new Minimatch(pattern, { dot: true });
    return SQLITE_PREBUILDS.filter(
      (name) => !excluded.match(`node_modules/better-sqlite3/prebuilds/${name}.node`)
    );
  }

  test("the Windows build leaves out the Mac and Linux SQLite binaries", () => {
    expect(keptSqlitePrebuilds("win32")).toEqual(["win32-arm64", "win32-x64"]);
  });

  test("the Linux build keeps the glibc SQLite binaries and only those", () => {
    expect(keptSqlitePrebuilds("linux")).toEqual(["linux-arm64", "linux-x64"]);
  });
});
