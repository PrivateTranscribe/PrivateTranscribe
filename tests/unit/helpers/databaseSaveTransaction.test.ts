import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

/**
 * The real DatabaseManager on a real SQLite file. A dictation's history save
 * (the row, the stats, the streak date and the retention trim) is one disk
 * commit, and a trim that fails never takes the saved row with it.
 */

const filename = path.resolve("src/helpers/database.js");
const requireHelper = createRequire(filename);

let userData: string;
let manager: any;

function start() {
  const module = { exports: undefined as any };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module,
    __dirname: path.dirname(filename),
    console: { log() {}, error() {}, warn() {} },
    process: { platform: process.platform, env: {} },
    require: (name: string) => {
      if (name === "electron") return { app: { getPath: () => userData } };
      return requireHelper(name);
    },
  });
  return new module.exports();
}

const texts = () => manager.getTranscriptions(100).map((row: { text: string }) => row.text);

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-history-save-"));
  manager = start();
});

afterEach(() => {
  manager?.db?.close();
  fs.rmSync(userData, { recursive: true, force: true });
});

describe("saving a dictation to history", () => {
  test("the row and its stats are saved together or not at all", () => {
    manager._updateStatsAndStreak = () => {
      throw new Error("stats write failed");
    };

    expect(() => manager.saveTranscription("half saved", 3)).toThrow("stats write failed");

    // Saved apart, the row was already on disk when the stats write failed.
    expect(texts()).toEqual([]);
    expect(manager.getStats().total_transcriptions).toBe(0);
  });

  test("the retention limit is applied in the same save", () => {
    for (const text of ["one", "two", "three"]) {
      manager.saveTranscription(text, 1, { trimTo: 2 });
    }
    expect(texts().sort()).toEqual(["three", "two"]);
    // Stats and streak keep counting what was trimmed away.
    expect(manager.getStats().total_transcriptions).toBe(3);
  });

  test("a trim that fails leaves the save standing", () => {
    manager.saveTranscription("earlier", 1);
    manager._trimTo = () => {
      throw new Error("trim failed");
    };

    const result = manager.saveTranscription("latest", 2, { trimTo: 1 });

    expect(result).toMatchObject({ success: true, trimFailed: true });
    expect(texts().sort()).toEqual(["earlier", "latest"]);
    expect(manager.getStats().total_transcriptions).toBe(2);
  });

  test("without a limit nothing is trimmed, and stats can be left out", () => {
    manager.saveTranscription("counted", 1);
    manager.saveTranscription("not counted", 1, { includeInStats: false });
    expect(texts().sort()).toEqual(["counted", "not counted"]);
    expect(manager.getStats().total_transcriptions).toBe(1);
  });
});
