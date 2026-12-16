import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, test } from "vitest";

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildLinuxWrapperScript, wrapLinuxBinary } = require("../../../scripts/lib/linux-launcher");

// The launcher is bash; Windows runners have none worth trusting here.
const bash = process.platform === "linux" ? "bash" : null;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Packs a stand-in binary that prints its arguments, wrapped like the real one. */
function packedApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-launcher-"));
  dirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "privatetranscribe"),
    '#!/bin/bash\necho "argv0=$0"; printf "%s\\n" "$@"\n',
    { mode: 0o755 }
  );
  wrapLinuxBinary(dir, "privatetranscribe");
  return dir;
}

function launch(dir: string, session: Record<string, string>, args: string[] = []) {
  return execFileSync(path.join(dir, "privatetranscribe"), args, {
    env: { PATH: "/usr/bin:/bin", ...session },
    encoding: "utf8",
  })
    .trim()
    .split("\n");
}

const gnomeWayland = {
  XDG_CURRENT_DESKTOP: "ubuntu:GNOME",
  XDG_SESSION_TYPE: "wayland",
  DISPLAY: ":0",
};

describe("the Linux launcher", () => {
  test("refuses an executable name the shell could misread", () => {
    expect(() => buildLinuxWrapperScript("a b")).toThrow();
    expect(() => buildLinuxWrapperScript("$(x)")).toThrow();
  });

  test("starts the renamed binary under the launcher's own name", () => {
    // exec -a keeps argv[0], which Chromium turns into the window's WM_CLASS,
    // so GNOME matches the window to the .desktop file's StartupWMClass.
    const script = buildLinuxWrapperScript("privatetranscribe");
    expect(script.startsWith("#!/bin/bash\n")).toBe(true);
    expect(script).toContain('exec -a "$0" "$HERE/privatetranscribe-app"');
  });

  test.runIf(bash)("runs the app under XWayland on GNOME Wayland", () => {
    const out = launch(packedApp(), gnomeWayland, ["--launch-at-login"]);
    expect(out).toEqual([
      expect.stringMatching(/\/privatetranscribe-app$/),
      "--ozone-platform=x11",
      "--launch-at-login",
    ]);
  });

  test.runIf(bash)("leaves other sessions and an explicit choice alone", () => {
    const dir = packedApp();
    expect(launch(dir, { ...gnomeWayland, XDG_SESSION_TYPE: "x11" }).slice(1)).toEqual([]);
    expect(launch(dir, { ...gnomeWayland, XDG_CURRENT_DESKTOP: "KDE" }).slice(1)).toEqual([]);
    // No XWayland to run on.
    expect(launch(dir, { ...gnomeWayland, DISPLAY: "" }).slice(1)).toEqual([]);
    expect(launch(dir, gnomeWayland, ["--ozone-platform=wayland"]).slice(1)).toEqual([
      "--ozone-platform=wayland",
    ]);
  });
});
