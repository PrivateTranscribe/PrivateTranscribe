import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const repoRoot = resolve(__dirname, "../../..");
const read = (relativePath: string) => readFileSync(resolve(repoRoot, relativePath), "utf8");
const SCRIPT = "scripts/verify-update-publisher.js";
const PUBLISHER = "Julsgaard Products";

/**
 * electron-updater checks a downloaded update's Authenticode signature only
 * when the installed app's app-update.yml names a publisherName; without one it
 * installs whatever the update feed serves. The release therefore stops when
 * the packaged file lacks it.
 */
describe("update publisher check in the release", () => {
  test("release.yml checks the packaged app-update.yml before anything is staged", () => {
    const workflow = read(".github/workflows/release.yml");
    const check = workflow.indexOf(`node ${SCRIPT} dist/win-unpacked/resources/app-update.yml`);
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(workflow.indexOf("Stage release files"));
  });

  test("electron-builder writes the publisher the check expects", () => {
    const config = JSON.parse(read("electron-builder.json"));
    expect(config.win.azureSignOptions.publisherName).toBe(PUBLISHER);
    expect(config.win.verifyUpdateCodeSignature).toBe(true);
  });
});

describe("verify-update-publisher.js", () => {
  function verify(contents: string | null) {
    const dir = mkdtempSync(join(tmpdir(), "pt-update-publisher-"));
    try {
      const file = join(dir, "app-update.yml");
      if (contents !== null) writeFileSync(file, contents);
      return spawnSync(process.execPath, [resolve(repoRoot, SCRIPT), file], {
        encoding: "utf8",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const FEED = [
    "provider: generic",
    "url: https://updates.privatetranscribe.com/win",
    "updaterCacheDirName: privatetranscribe-updater",
  ].join("\n");

  test("passes the file 0.26.2 shipped", () => {
    const result = verify(`${FEED}\npublisherName:\n  - ${PUBLISHER}\n`);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  test("passes a single publisher written as a string", () => {
    expect(verify(`${FEED}\npublisherName: ${PUBLISHER}\n`).status).toBe(0);
  });

  test("fails a file without publisherName, naming the field", () => {
    const result = verify(`${FEED}\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("publisherName");
  });

  test("fails a file that names another publisher", () => {
    const result = verify(`${FEED}\npublisherName:\n  - Someone Else\n`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Someone Else");
  });

  test("fails when the file is missing", () => {
    expect(verify(null).status).toBe(1);
  });
});
