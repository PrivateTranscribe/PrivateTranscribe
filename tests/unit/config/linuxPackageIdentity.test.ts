import { describe, expect, test } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  MAIN_WINDOW_CONFIG,
  CONTROL_PANEL_CONFIG,
  getWindowIcon,
} = require("../../../src/helpers/windowConfig");

const repoRoot = resolve(__dirname, "../../..");
const config = JSON.parse(readFileSync(resolve(repoRoot, "electron-builder.json"), "utf8"));

/**
 * Without its own icon the Linux package silently took the macOS one, which still
 * held an old logo. The dock, app grid and notifications all showed that.
 */
describe("what Linux shows for the package", () => {
  const iconDir = resolve(repoRoot, config.linux.icon);

  test("the icon folder holds each size at the size its name says", () => {
    const files = readdirSync(iconDir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const png = readFileSync(resolve(iconDir, file));
      const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}.png`;
      expect(file).toBe(size);
    }
    // 48 is the app list, 64 and 128 the dock and app grid at 100% and 200%.
    for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
      expect(files).toContain(`${size}x${size}.png`);
    }
  });

  test("the window icon ships beside the app", () => {
    const icon = config.linux.extraResources.find(
      (entry: { to?: string }) => entry.to === "linux-window-icon.png"
    );
    expect(icon.from).toBe("resources/linux/icons/256x256.png");
  });

  test("the package and the software centre page say the same about the app", () => {
    const metainfo = readFileSync(
      resolve(repoRoot, "resources/linux/com.privatetranscribe.app.metainfo.xml"),
      "utf8"
    ).replace(/\s+/g, " ");
    const { license } = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
    // The launcher takes linux.description; the .deb takes fpm's, whose first line is
    // the summary.
    const { fpm } = config.deb;
    const [summary, about] = fpm[fpm.indexOf("--description") + 1].split("\n");
    expect(summary).toMatch(/dictation/i);
    expect(config.linux.description).toBe(summary);
    expect(metainfo).toContain(`<summary>${summary}</summary>`);
    expect(metainfo).toContain(`<p> ${about} </p>`);
    expect(metainfo).toContain(`<project_license>${license}</project_license>`);
  });

  test("a search for dictation finds the app", () => {
    // GNOME searches the name and the keywords, not the comment.
    expect(config.linux.desktop.entry.Keywords.split(";")).toContain("dictation");
  });

  test("both windows are called PrivateTranscribe", () => {
    // GNOME put the overlay's old title in "Voice Recorder is ready".
    expect(MAIN_WINDOW_CONFIG.title).toBe("PrivateTranscribe");
    expect(CONTROL_PANEL_CONFIG.title).toBe("PrivateTranscribe");
  });

  test("a window finds its icon file on Linux", () => {
    expect(getWindowIcon("linux")).toMatch(/256x256\.png$/);
  });
});
