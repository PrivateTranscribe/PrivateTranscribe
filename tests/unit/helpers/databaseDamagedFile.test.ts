import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

/**
 * The real DatabaseManager on real SQLite files, with Electron replaced by a
 * user data folder in the temp directory. A history file that SQLite calls
 * damaged must not stop the app: it is moved aside, never deleted, and a fresh
 * one takes its place.
 */

const filename = path.resolve("src/helpers/database.js");
const requireHelper = createRequire(filename);
const RealDatabase = requireHelper("better-sqlite3");

let userData: string;
const open: Array<{ db: { close(): void } | null }> = [];

function loadDatabaseManager() {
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
  return module.exports;
}

function start() {
  const DatabaseManager = loadDatabaseManager();
  const manager = new DatabaseManager();
  open.push(manager);
  return manager;
}

function stop(manager: { db: { close(): void } | null }) {
  manager.db?.close();
  manager.db = null;
}

const dbFile = () => path.join(userData, "transcriptions.db");
const savedCopies = () => fs.readdirSync(userData).filter((name) => name.includes(".damaged-"));

/** A history with one row, written and closed the way the app leaves it. */
function seedHistory() {
  const manager = start();
  manager.saveTranscription("the original history row", 2);
  stop(manager);
  return fs.statSync(dbFile()).size;
}

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-history-damage-"));
});

afterEach(() => {
  for (const manager of open.splice(0)) {
    try {
      manager.db?.close();
    } catch {
      // Already closed.
    }
  }
  fs.rmSync(userData, { recursive: true, force: true });
});

describe("a damaged history file at startup", () => {
  test.each([
    [
      "truncated mid-page",
      (size: number) => {
        expect(size).toBeGreaterThan(4096);
        fs.truncateSync(dbFile(), 1000);
      },
    ],
    [
      "with a damaged first page",
      () => {
        const fd = fs.openSync(dbFile(), "r+");
        try {
          fs.writeSync(fd, Buffer.alloc(4096, 0xab), 0, 4096, 0);
        } finally {
          fs.closeSync(fd);
        }
      },
    ],
  ])("%s is moved aside and a fresh history starts", (_label, damage) => {
    damage(seedHistory());
    const damagedBytes = fs.readFileSync(dbFile());

    const manager = start();

    // The app is up and history works on a fresh file.
    expect(manager.getTranscriptions()).toEqual([]);
    manager.saveTranscription("after the damage", 1);
    expect(manager.getTranscriptions().map((row: { text: string }) => row.text)).toEqual([
      "after the damage",
    ]);

    // The damaged file is kept, byte for byte, next to the fresh one.
    const copies = savedCopies();
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatch(/^transcriptions\.damaged-\d{4}-\d{2}-\d{2}-\d{6}\.db$/);
    expect(fs.readFileSync(path.join(userData, copies[0]))).toEqual(damagedBytes);

    // The user is told where it is.
    expect(manager.getRecoveryNotice()).toMatchObject({
      savedPath: path.join(userData, copies[0]),
      inMemory: false,
    });
  });

  test("the notice outlasts a restart until it is dismissed", () => {
    fs.truncateSync((seedHistory(), dbFile()), 1000);
    const first = start();
    const savedPath = first.getRecoveryNotice().savedPath;
    stop(first);

    // A start-at-login launch can keep the control panel hidden.
    const second = start();
    expect(second.getRecoveryNotice()?.savedPath).toBe(savedPath);
    second.dismissRecoveryNotice();
    expect(second.getRecoveryNotice()).toBeNull();
    stop(second);

    const third = start();
    expect(third.getRecoveryNotice()).toBeNull();
    expect(savedCopies()).toHaveLength(1);
  });

  test("a journal left beside the damaged file moves with it", () => {
    // SQLite replays or discards a journal it can read on the first open, so
    // only one it left behind is still there when the file is moved. That one
    // must go with the file, or the fresh history would replay it.
    const DatabaseManager = loadDatabaseManager();
    fs.writeFileSync(dbFile(), "damaged bytes");
    fs.writeFileSync(dbFile() + "-journal", "journal bytes");

    const saved = DatabaseManager.moveDamagedDatabaseAside(dbFile());

    expect(fs.readFileSync(saved + "-journal", "utf8")).toBe("journal bytes");
    expect(fs.existsSync(dbFile() + "-journal")).toBe(false);
    expect(fs.existsSync(dbFile())).toBe(false);
  });

  test("an earlier saved copy is never overwritten", () => {
    const DatabaseManager = loadDatabaseManager();
    const now = new Date(2026, 11, 11, 1, 2, 3);
    fs.writeFileSync(dbFile(), "first damage");
    const first = DatabaseManager.moveDamagedDatabaseAside(dbFile(), now);
    fs.writeFileSync(dbFile(), "second damage");
    const second = DatabaseManager.moveDamagedDatabaseAside(dbFile(), now);

    expect(path.basename(first)).toBe("transcriptions.damaged-2026-12-11-010203.db");
    expect(path.basename(second)).toBe("transcriptions.damaged-2026-12-11-010203-2.db");
    expect(fs.readFileSync(first, "utf8")).toBe("first damage");
    expect(fs.readFileSync(second, "utf8")).toBe("second damage");
  });

  test("a file that cannot be opened for another reason stays where it is", () => {
    // A folder where the file should be: SQLite cannot open it, but nothing
    // says the history is damaged, so nothing may be moved.
    fs.mkdirSync(dbFile());
    expect(() => start()).toThrow();
    expect(fs.statSync(dbFile()).isDirectory()).toBe(true);
    expect(savedCopies()).toEqual([]);
  });

  test.runIf(process.platform === "win32")(
    "a damaged file that cannot be moved leaves history in memory for this run",
    () => {
      fs.truncateSync((seedHistory(), dbFile()), 1000);
      // Another handle on the file makes the rename fail on Windows.
      const holder = new RealDatabase(dbFile());
      try {
        const manager = start();
        expect(manager.getRecoveryNotice()).toMatchObject({ savedPath: null, inMemory: true });
        manager.saveTranscription("kept in memory", 1);
        expect(manager.getTranscriptions()).toHaveLength(1);
        expect(savedCopies()).toEqual([]);
        // Nothing to tell on the next start: that one opens the file again.
        expect(fs.existsSync(path.join(userData, "history-recovery-notice.json"))).toBe(false);
      } finally {
        holder.close();
      }
    }
  );

  // A lock is not damage: another program holding the file must never make a
  // healthy history vanish into a saved copy.
  test("a file another connection holds locked stays where it is", () => {
    seedHistory();
    const holder = new RealDatabase(dbFile());
    holder.exec("BEGIN EXCLUSIVE");
    try {
      expect(() => start()).toThrow(/locked|busy/i);
      expect(savedCopies()).toEqual([]);
      expect(fs.existsSync(path.join(userData, "history-recovery-notice.json"))).toBe(false);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    const manager = start();
    expect(manager.getTranscriptions()).toHaveLength(1);
  }, 20_000);

  test("a read-only file stays where it is", () => {
    seedHistory();
    // A fresh profile has no streak date for an old row, so the start writes.
    const raw = new RealDatabase(dbFile());
    raw.exec("DELETE FROM streak_activity");
    raw.close();
    fs.chmodSync(dbFile(), 0o444);
    try {
      expect(() => start()).toThrow(/readonly|read-only/i);
      expect(savedCopies()).toEqual([]);
      expect(fs.existsSync(dbFile())).toBe(true);
    } finally {
      fs.chmodSync(dbFile(), 0o644);
    }
  });

  test("a healthy history opens with no notice", () => {
    seedHistory();
    const manager = start();
    expect(manager.getRecoveryNotice()).toBeNull();
    expect(manager.getTranscriptions()).toHaveLength(1);
    expect(savedCopies()).toEqual([]);
  });
});
