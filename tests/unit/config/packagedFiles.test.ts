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

  /** The paths the exclusion naming `folder` leaves in a package for `platform`. */
  function keptBy(folder: string, platform: string, paths: string[]) {
    const rule = (config.files as string[]).find(
      (pattern) => pattern.includes(folder) && pattern.includes("${platform}")
    );
    expect(rule).toBeDefined();
    const pattern = rule!.slice(1).replace("${platform}", platform);
    // The minimatch electron-builder itself matches files with.
    const builderRequire = createRequire(require.resolve("app-builder-lib/out/fileMatcher.js"));
    const { Minimatch } = builderRequire("minimatch");
    const excluded = new Minimatch(pattern, { dot: true });
    return paths.filter((file) => !excluded.match(`node_modules/${file}`));
  }

  const keptSqlitePrebuilds = (platform: string) =>
    keptBy(
      "better-sqlite3/prebuilds/",
      platform,
      SQLITE_PREBUILDS.map((name) => `better-sqlite3/prebuilds/${name}.node`)
    ).map((file) => file.slice("better-sqlite3/prebuilds/".length, -".node".length));

  test("the Windows build leaves out the Mac and Linux SQLite binaries", () => {
    expect(keptSqlitePrebuilds("win32")).toEqual(["win32-arm64", "win32-x64"]);
  });

  test("the Linux build keeps the glibc SQLite binaries and only those", () => {
    expect(keptSqlitePrebuilds("linux")).toEqual(["linux-arm64", "linux-x64"]);
  });

  /**
   * onnxruntime-node ships its bindings for every system. Windows cannot check
   * the signature of a macOS or Linux library, and the Microsoft Store wants
   * every .node file in the package signed.
   */
  test.each(["win32", "linux"])("the %s build keeps only its own onnxruntime files", (platform) => {
    const folder = "onnxruntime-node/bin/napi-v3/";
    const files = ["darwin", "linux", "win32"].flatMap((name) =>
      ["arm64", "x64"].map((arch) => `${folder}${name}/${arch}/onnxruntime_binding.node`)
    );
    expect(keptBy(folder, platform, files)).toEqual(
      files.filter((file) => file.startsWith(`${folder}${platform}/`))
    );
  });
});

/**
 * The app does not start without the sound library, and whisper-server and
 * llama-server do not without libgomp. electron-builder asks for neither. A
 * normal Ubuntu desktop has both, so only a slim one shows that they are missing.
 */
describe("libraries the .deb asks for", () => {
  const { fpm, depends } = config.deb;
  const asked = (fpm as string[]).filter((_, i) => fpm[i - 1] === "--depends");

  test("the app's sound library and the engines' libgomp are installed with it", () => {
    // Ubuntu 24.04 renamed libasound2. The new name comes first, since the old one
    // is also offered by another package there.
    expect(asked).toEqual(["libasound2t64 | libasound2", "libgomp1"]);
  });

  test("they are added to electron-builder's own list, not put in its place", () => {
    expect(depends).toBeUndefined();
  });
});
