const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");
const { app } = require("electron");

// Kept in userData until the user dismisses the notice, so a launch that starts
// the control panel hidden (start at login) still tells them on a later open.
const RECOVERY_NOTICE_FILE = "history-recovery-notice.json";

// The SQLite errors that mean the file itself is damaged. A lock, a permission
// problem or a full disk is not damage: moving the file aside then would make a
// healthy history vanish.
function isDamagedDatabaseError(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return code === "SQLITE_NOTADB" || code.startsWith("SQLITE_CORRUPT");
}

const SIDECAR_SUFFIXES = ["-journal", "-wal", "-shm"];

function pad2(value) {
  return String(value).padStart(2, "0");
}

/**
 * Moves a damaged database, and any journal SQLite would otherwise replay into
 * the fresh file, aside next to itself under a dated name. Never deletes, and
 * never overwrites an earlier saved copy: Windows rename replaces silently.
 * Returns the saved path of the database file.
 */
function moveDamagedDatabaseAside(dbPath, now = new Date()) {
  const dir = path.dirname(dbPath);
  const ext = path.extname(dbPath);
  const base = path.basename(dbPath, ext);
  const stamp =
    `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}-` +
    `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;

  const taken = (candidate) =>
    [candidate, ...SIDECAR_SUFFIXES.map((suffix) => candidate + suffix)].some((p) =>
      fs.existsSync(p)
    );
  let savedPath = null;
  for (let attempt = 1; attempt <= 100; attempt++) {
    const name = `${base}.damaged-${stamp}${attempt > 1 ? `-${attempt}` : ""}${ext}`;
    const candidate = path.join(dir, name);
    if (!taken(candidate)) {
      savedPath = candidate;
      break;
    }
  }
  if (!savedPath) {
    throw new Error("No free name to save the damaged history file under");
  }

  fs.renameSync(dbPath, savedPath);
  for (const suffix of SIDECAR_SUFFIXES) {
    if (fs.existsSync(dbPath + suffix)) {
      try {
        fs.renameSync(dbPath + suffix, savedPath + suffix);
      } catch (error) {
        console.error(`Could not move ${path.basename(dbPath + suffix)} aside:`, error.message);
      }
    }
  }
  return savedPath;
}

class DatabaseManager {
  constructor() {
    this.db = null;
    // { savedPath, inMemory, at } once a damaged file was moved aside, until
    // the user dismisses the notice.
    this.recoveryNotice = null;
    this.initDatabase();
  }

  _databasePath() {
    const dbFileName =
      process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db";
    return path.join(app.getPath("userData"), dbFileName);
  }

  _recoveryNoticePath() {
    return path.join(app.getPath("userData"), RECOVERY_NOTICE_FILE);
  }

  _closeQuietly() {
    try {
      this.db?.close();
    } catch (_) {
      // A handle on a damaged file may refuse to close cleanly; it is dropped either way.
    }
    this.db = null;
  }

  /**
   * Opens the history database. A file SQLite calls damaged is moved aside
   * next to itself and a fresh one takes its place, so the app still starts
   * and dictation works. If the move itself fails, history lives in memory
   * for this run rather than stopping the app.
   */
  initDatabase() {
    const dbPath = this._databasePath();
    this._loadRecoveryNotice();
    try {
      return this._openAndSetUp(dbPath);
    } catch (error) {
      if (!isDamagedDatabaseError(error)) {
        console.error("Database initialization failed:", error.message);
        // Let go of the file, so nothing else finds it held open.
        this._closeQuietly();
        throw error;
      }
      console.error(`History database is damaged (${error.code}): ${error.message}`);
      this._closeQuietly();

      let savedPath = null;
      try {
        savedPath = moveDamagedDatabaseAside(dbPath);
        console.error("Damaged history database saved as:", savedPath);
      } catch (moveError) {
        console.error("Could not move the damaged history database aside:", moveError.message);
      }

      if (savedPath) {
        this._openAndSetUp(dbPath);
      } else {
        this._openAndSetUp(":memory:");
      }
      this._setRecoveryNotice({
        savedPath,
        inMemory: !savedPath,
        at: new Date().toISOString(),
      });
      return true;
    }
  }

  _loadRecoveryNotice() {
    try {
      const raw = fs.readFileSync(this._recoveryNoticePath(), "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        this.recoveryNotice = {
          savedPath: typeof parsed.savedPath === "string" ? parsed.savedPath : null,
          inMemory: parsed.inMemory === true,
          at: typeof parsed.at === "string" ? parsed.at : null,
        };
      }
    } catch (_) {
      // No pending notice, or an unreadable one: nothing to show.
    }
  }

  _setRecoveryNotice(notice) {
    this.recoveryNotice = notice;
    // An in-memory run is over at the next start, so only a saved copy is
    // worth telling about on a later launch.
    if (notice.inMemory) return;
    try {
      fs.writeFileSync(this._recoveryNoticePath(), JSON.stringify(notice));
    } catch (error) {
      console.error("Could not keep the history recovery notice:", error.message);
    }
  }

  /** The pending notice about a damaged history file, or null. */
  getRecoveryNotice() {
    return this.recoveryNotice;
  }

  dismissRecoveryNotice() {
    this.recoveryNotice = null;
    try {
      fs.unlinkSync(this._recoveryNoticePath());
    } catch (_) {
      // Already gone.
    }
    return { success: true };
  }

  _openAndSetUp(dbPath) {
    this.db = new Database(dbPath);

    // Restrict the database file to owner read/write only.
    // This prevents other OS users on shared systems from reading transcription history.
    // Skipped on Windows where NTFS ACLs on the userData directory provide equivalent isolation.
    if (process.platform !== "win32" && dbPath !== ":memory:") {
      try {
        fs.chmodSync(dbPath, 0o600);
      } catch (_) {
        // Non-fatal: best-effort on exotic/networked filesystems.
      }
    }

    this.db.exec(`
        CREATE TABLE IF NOT EXISTS transcriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          text TEXT NOT NULL,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          include_in_stats INTEGER NOT NULL DEFAULT 1
        )
      `);

    // Streaks need only a local calendar date and representative timestamp.
    // Keeping this metadata separate lets transcript retention remain a strict
    // privacy limit without sacrificing the user's activity streak.
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS streak_activity (
          local_date TEXT PRIMARY KEY,
          timestamp DATETIME NOT NULL
        )
      `);

    this.db.exec(`
        CREATE TABLE IF NOT EXISTS custom_dictionary (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          word TEXT NOT NULL UNIQUE,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

    // Correction memory: learns mappings from what the model output -> what the user actually wanted.
    // Stored locally for privacy. Used to snap future transcripts to preferred spellings / identifiers.
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS correction_memory (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source TEXT NOT NULL,
          target TEXT NOT NULL,
          count INTEGER DEFAULT 1,
          last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(source, target)
        )
      `);

    // Aggregate stats table - stores running totals independent of transcription history
    // These are not sensitive (just counts/times) so they persist even when transcriptions are cleared
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS stats (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          total_words INTEGER DEFAULT 0,
          total_transcriptions INTEGER DEFAULT 0,
          total_seconds REAL DEFAULT 0,
          average_wpm REAL DEFAULT 0,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

    // User-defined voice actions for the Action Engine (beta feature).
    // CRUD is handled by ActionEngineManager; this table is created here so
    // that all schema lives in one place and migrations can reference it.
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS actions (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          trigger_phrase TEXT NOT NULL,
          trigger_mode TEXT NOT NULL DEFAULT 'contains',
          action_type TEXT NOT NULL,
          action_config TEXT NOT NULL DEFAULT '{}',
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

    // Action run history - append-only log of every action execution.
    // action_id / action_name / action_type are snapshotted at execution time so
    // that records remain useful even after the source action is deleted.
    // trigger_text is NULL for manual (test) executions triggered from the UI.
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS action_runs (
          id TEXT PRIMARY KEY,
          action_id TEXT NOT NULL,
          action_name TEXT NOT NULL,
          action_type TEXT NOT NULL,
          trigger_text TEXT,
          triggered_by TEXT NOT NULL DEFAULT 'manual',
          success INTEGER NOT NULL,
          output TEXT,
          error TEXT,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          triggered_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

    // Call transcripts. CRUD is handled by CallStore. `text` is NULL from the
    // moment a phrase is heard until the engine has written it. Times in
    // call_segments are milliseconds since the call started, the others are
    // milliseconds since 1970. `sound_until` is NULL once the sound is deleted.
    this.db.exec(`
        CREATE TABLE IF NOT EXISTS calls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          app TEXT NOT NULL,
          language TEXT NOT NULL,
          engine TEXT NOT NULL,
          model TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          end_reason TEXT,
          speaker_names TEXT NOT NULL DEFAULT '{}',
          speaker_count INTEGER,
          sound_until INTEGER
        );
        CREATE TABLE IF NOT EXISTS call_segments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          call_id INTEGER NOT NULL,
          track TEXT NOT NULL,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          text TEXT,
          speaker INTEGER
        );
        CREATE INDEX IF NOT EXISTS call_segments_by_call ON call_segments (call_id, start_ms)
      `);

    // Ensure stats row exists
    this.db.exec(`
        INSERT OR IGNORE INTO stats (id, total_words, total_transcriptions, total_seconds, average_wpm)
        VALUES (1, 0, 0, 0, 0)
      `);

    // Migration: Add include_in_stats column if it doesn't exist (for existing databases)
    try {
      const txnColumns = this.db.prepare("PRAGMA table_info(transcriptions)").all();
      const hasIncludeInStats = txnColumns.some((col) => col.name === "include_in_stats");
      if (!hasIncludeInStats) {
        console.log("Migrating transcriptions table: adding include_in_stats column");
        this.db.exec(
          `ALTER TABLE transcriptions ADD COLUMN include_in_stats INTEGER NOT NULL DEFAULT 1`
        );
      }
    } catch (migrationError) {
      console.error("Migration warning:", migrationError.message);
    }

    // Backfill date-only streak metadata before strict history trimming can
    // remove older transcript text. This migration is idempotent.
    try {
      const rows = this.db
        .prepare(
          `SELECT timestamp FROM transcriptions WHERE include_in_stats = 1 ORDER BY timestamp ASC`
        )
        .all();
      const insertActivity = this.db.prepare(
        `INSERT OR IGNORE INTO streak_activity (local_date, timestamp) VALUES (?, ?)`
      );
      const backfill = this.db.transaction((timestamps) => {
        for (const row of timestamps) {
          insertActivity.run(this._toLocalDateKey(row.timestamp), row.timestamp);
        }
      });
      backfill(rows);
    } catch (migrationError) {
      console.error("Migration warning (streak activity):", migrationError.message);
    }

    // Migration: Add average_wpm column if it doesn't exist (for existing databases)
    try {
      const columns = this.db.prepare("PRAGMA table_info(stats)").all();
      const hasAverageWpm = columns.some((col) => col.name === "average_wpm");
      if (!hasAverageWpm) {
        console.log("Migrating stats table: adding average_wpm column");
        this.db.exec(`ALTER TABLE stats ADD COLUMN average_wpm REAL DEFAULT 0`);
        // Calculate initial WPM from existing data
        const stats = this.db
          .prepare("SELECT total_words, total_seconds FROM stats WHERE id = 1")
          .get();
        if (stats && stats.total_seconds > 0) {
          const averageWpm = stats.total_words / (stats.total_seconds / 60);
          this.db.prepare("UPDATE stats SET average_wpm = ? WHERE id = 1").run(averageWpm);
        }
      }
    } catch (migrationError) {
      console.error("Migration warning:", migrationError.message);
    }

    // Migration: Add confirmed column to correction_memory if it doesn't exist.
    // confirmed=1 means the user explicitly added/confirmed the correction via the UI,
    // so it should apply immediately regardless of count.
    try {
      const cmColumns = this.db.prepare("PRAGMA table_info(correction_memory)").all();
      const hasConfirmed = cmColumns.some((col) => col.name === "confirmed");
      if (!hasConfirmed) {
        console.log("Migrating correction_memory table: adding confirmed column");
        this.db.exec(`ALTER TABLE correction_memory ADD COLUMN confirmed INTEGER DEFAULT 0`);
      }
    } catch (migrationError) {
      console.error("Migration warning (correction_memory.confirmed):", migrationError.message);
    }

    return true;
  }

  _toLocalDateKey(timestamp) {
    const value = String(timestamp || "");
    const parsed = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
      ? new Date(value.replace(" ", "T") + "Z")
      : new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error("Invalid streak timestamp");
    }
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
  }

  _recordStreakActivity(timestamp) {
    this.db
      .prepare(`INSERT OR IGNORE INTO streak_activity (local_date, timestamp) VALUES (?, ?)`)
      .run(this._toLocalDateKey(timestamp), timestamp);
  }

  _updateStatsAndStreak(text, durationSeconds, timestamp) {
    const wordCount = text.split(/\s+/).filter(Boolean).length;
    const actualSeconds =
      durationSeconds && durationSeconds > 0 ? durationSeconds : (wordCount / 150) * 60;
    const currentStats = this.db.prepare("SELECT * FROM stats WHERE id = 1").get();
    const newTotalWords = (currentStats?.total_words || 0) + wordCount;
    const newTotalSeconds = (currentStats?.total_seconds || 0) + actualSeconds;
    const averageWPM = newTotalSeconds > 0 ? newTotalWords / (newTotalSeconds / 60) : 0;

    this.db
      .prepare(
        `
          UPDATE stats
          SET total_words = total_words + ?,
              total_transcriptions = total_transcriptions + 1,
              total_seconds = total_seconds + ?,
              average_wpm = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = 1
        `
      )
      .run(wordCount, actualSeconds, averageWPM);
    this._recordStreakActivity(timestamp);
  }

  recordTranscriptionActivity(text, durationSeconds = null) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const recordActivity = this.db.transaction(() => {
        const { timestamp } = this.db.prepare("SELECT CURRENT_TIMESTAMP AS timestamp").get();
        this._updateStatsAndStreak(text, durationSeconds, timestamp);
        return timestamp;
      });
      return { success: true, timestamp: recordActivity() };
    } catch (error) {
      console.error("Error recording transcription activity:", error.message);
      throw error;
    }
  }

  /**
   * @param {{ includeInStats?: boolean, trimTo?: number }} [options] trimTo:
   *   keep only the newest this many transcripts. The insert, the stats and
   *   the trim are one disk commit instead of three or four, and a trim that
   *   fails rolls back alone: the save stands, as it did when they were apart.
   */
  saveTranscription(text, durationSeconds = null, options = {}) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const includeInStats = options?.includeInStats !== false;
      const trimTo =
        Number.isInteger(options?.trimTo) && options.trimTo > 0 ? options.trimTo : null;

      const save = this.db.transaction(() => {
        const result = this.db
          .prepare("INSERT INTO transcriptions (text, include_in_stats) VALUES (?, ?)")
          .run(text, includeInStats ? 1 : 0);
        const transcription = this.db
          .prepare("SELECT * FROM transcriptions WHERE id = ?")
          .get(result.lastInsertRowid);

        if (includeInStats) {
          this._updateStatsAndStreak(text, durationSeconds, transcription.timestamp);
        }

        let trimError = null;
        if (trimTo !== null) {
          try {
            // A nested transaction is a savepoint: on failure only the trim
            // is undone, and the save above still commits.
            this.db.transaction(() => this._trimTo(trimTo))();
          } catch (error) {
            trimError = error;
          }
        }
        return { id: result.lastInsertRowid, transcription, trimError };
      });

      const { id, transcription, trimError } = save();
      if (trimError) {
        console.error("Failed to trim transcriptions after save:", trimError.message);
      }
      return { id, success: true, transcription, ...(trimError ? { trimFailed: true } : {}) };
    } catch (error) {
      console.error("Error saving transcription:", error.message);
      throw error;
    }
  }

  getTranscriptions(limit = 50) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const stmt = this.db.prepare("SELECT * FROM transcriptions ORDER BY timestamp DESC LIMIT ?");
      const transcriptions = stmt.all(limit);
      return transcriptions;
    } catch (error) {
      console.error("Error getting transcriptions:", error.message);
      throw error;
    }
  }

  clearTranscriptions() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const result = this.db.prepare("DELETE FROM transcriptions").run();
      return { cleared: result.changes, success: true };
    } catch (error) {
      console.error("Error clearing transcriptions:", error.message);
      throw error;
    }
  }

  deleteTranscription(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const stmt = this.db.prepare("DELETE FROM transcriptions WHERE id = ?");
      const result = stmt.run(id);
      console.log(`🗑️ Deleted transcription ${id}, affected rows: ${result.changes}`);
      return { success: result.changes > 0, id };
    } catch (error) {
      console.error("❌ Error deleting transcription:", error);
      throw error;
    }
  }

  // Deletes every transcript beyond the newest `limit` entries. Streak metadata
  // lives separately and contains no transcript text, so this limit is exact.
  trimTranscriptions(limit) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      if (limit <= 0) {
        return this.clearTranscriptions();
      }
      return { trimmed: this._trimTo(limit), success: true };
    } catch (error) {
      console.error("Error trimming transcriptions:", error.message);
      throw error;
    }
  }

  _trimTo(limit) {
    return this.db
      .prepare(
        `
        DELETE FROM transcriptions
        WHERE id NOT IN (
          SELECT id FROM transcriptions
          ORDER BY timestamp DESC, id DESC
          LIMIT ?
        )
      `
      )
      .run(limit).changes;
  }

  getDictionary() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const stmt = this.db.prepare("SELECT word FROM custom_dictionary ORDER BY id ASC");
      const rows = stmt.all();
      return rows.map((row) => row.word);
    } catch (error) {
      console.error("Error getting dictionary:", error.message);
      throw error;
    }
  }

  setDictionary(words) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const transaction = this.db.transaction((wordList) => {
        this.db.prepare("DELETE FROM custom_dictionary").run();
        const insert = this.db.prepare("INSERT OR IGNORE INTO custom_dictionary (word) VALUES (?)");
        for (const word of wordList) {
          const trimmed = typeof word === "string" ? word.trim() : "";
          if (trimmed) {
            insert.run(trimmed);
          }
        }
      });
      transaction(words);
      return { success: true };
    } catch (error) {
      console.error("Error setting dictionary:", error.message);
      throw error;
    }
  }

  getCorrectionMemory(limit = 500) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 500, 5000));
      const stmt = this.db.prepare(
        "SELECT source, target, count, confirmed, last_seen_at, created_at FROM correction_memory ORDER BY count DESC, last_seen_at DESC LIMIT ?"
      );
      return stmt.all(safeLimit);
    } catch (error) {
      console.error("Error getting correction memory:", error.message);
      throw error;
    }
  }

  deleteCorrection(source) {
    try {
      const stmt = this.db.prepare("DELETE FROM correction_memory WHERE source = ?");
      stmt.run(source);
      return { success: true };
    } catch (error) {
      console.error("Error deleting correction:", error.message);
      return { success: false, error: error.message };
    }
  }

  upsertCorrection(source, target, confirmed = false) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const src = typeof source === "string" ? source.trim() : "";
      const tgt = typeof target === "string" ? target.trim() : "";
      if (!src || !tgt || src === tgt) {
        return { success: false, reason: "invalid" };
      }

      const confirmedInt = confirmed ? 1 : 0;
      const stmt = this.db.prepare(`
        INSERT INTO correction_memory (source, target, count, confirmed, last_seen_at)
        VALUES (?, ?, 1, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(source, target)
        DO UPDATE SET
          count = count + 1,
          last_seen_at = CURRENT_TIMESTAMP,
          confirmed = MAX(confirmed, excluded.confirmed)
      `);
      stmt.run(src, tgt, confirmedInt);
      return { success: true };
    } catch (error) {
      console.error("Error upserting correction:", error.message);
      throw error;
    }
  }

  /**
   * @param {{ replace?: boolean }} [options] replace: drop every other target
   *   stored for this source first. The Correction Memory page's "Update
   *   correction" promises to overwrite; without this the old row stayed, and
   *   with a higher count it kept winning.
   */
  confirmCorrection(source, target, options = {}) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const src = typeof source === "string" ? source.trim() : "";
      const tgt = typeof target === "string" ? target.trim() : "";
      if (!src || !tgt || src === tgt) {
        return { success: false, reason: "invalid" };
      }

      if (options?.replace === true) {
        const replaceTarget = this.db.transaction(() => {
          this.db
            .prepare("DELETE FROM correction_memory WHERE source = ? AND target != ?")
            .run(src, tgt);
          this._confirmCorrectionRow(src, tgt);
        });
        replaceTarget();
        return { success: true };
      }

      this._confirmCorrectionRow(src, tgt);
      return { success: true };
    } catch (error) {
      console.error("Error confirming correction:", error.message);
      throw error;
    }
  }

  _confirmCorrectionRow(src, tgt) {
    // Insert with count=2 and confirmed=1 so the correction applies immediately
    // (snapTranscript requires count>=2 OR confirmed=1).
    // On conflict: bump count if already >=2, otherwise lift to 2; always mark confirmed.
    this.db
      .prepare(
        `
        INSERT INTO correction_memory (source, target, count, confirmed, last_seen_at)
        VALUES (?, ?, 2, 1, CURRENT_TIMESTAMP)
        ON CONFLICT(source, target)
        DO UPDATE SET count = CASE WHEN count < 2 THEN 2 ELSE count + 1 END,
                      confirmed = 1,
                      last_seen_at = CURRENT_TIMESTAMP
      `
      )
      .run(src, tgt);
  }

  getStats() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const stmt = this.db.prepare("SELECT * FROM stats WHERE id = 1");
      const stats = stmt.get();
      return stats || { total_words: 0, total_transcriptions: 0, total_seconds: 0 };
    } catch (error) {
      console.error("Error getting stats:", error.message);
      return { total_words: 0, total_transcriptions: 0, total_seconds: 0 };
    }
  }

  getStreakDates() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const stmt = this.db.prepare(`
        SELECT timestamp
        FROM streak_activity
        ORDER BY timestamp DESC
      `);
      return stmt.all().map((r) => r.timestamp);
    } catch (error) {
      console.error("Error getting streak dates:", error.message);
      return [];
    }
  }

  resetStats() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }

      const tx = this.db.transaction(() => {
        this.db
          .prepare(
            `
          UPDATE stats
          SET total_words = 0,
              total_transcriptions = 0,
              total_seconds = 0,
              average_wpm = 0,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = 1
        `
          )
          .run();

        // Reset the streak basis as well by marking all existing history entries as
        // excluded from aggregate/streak calculations. This preserves transcript history
        // while giving the user a true "fresh stats" reset.
        this.db
          .prepare(`UPDATE transcriptions SET include_in_stats = 0 WHERE include_in_stats != 0`)
          .run();
        this.db.prepare("DELETE FROM streak_activity").run();
      });

      tx();
      return { success: true };
    } catch (error) {
      console.error("Error resetting stats:", error.message);
      throw error;
    }
  }

  cleanup() {
    console.log("Starting database cleanup...");
    try {
      const dbPath = path.join(
        app.getPath("userData"),
        process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db"
      );
      if (this.db) {
        this.db.close();
        this.db = null;
      }
      if (fs.existsSync(dbPath)) {
        fs.unlinkSync(dbPath);
        console.log("✅ Database file deleted:", dbPath);
      }
    } catch (error) {
      console.error("❌ Error deleting database file:", error);
    }
  }
}

module.exports = DatabaseManager;
module.exports.moveDamagedDatabaseAside = moveDamagedDatabaseAside;
module.exports.isDamagedDatabaseError = isDamagedDatabaseError;
