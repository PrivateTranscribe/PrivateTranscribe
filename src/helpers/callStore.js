"use strict";

/**
 * CallStore - saved calls in the history database. The tables are created in
 * database.js, with the rest of the schema.
 *
 * A line is saved the moment somebody stops talking, with no text yet, and gets
 * its text when the engine is done. A line whose text is still missing after a
 * crash is therefore known, and can be finished while its sound is there.
 */

const CALL_COLUMNS = `
  id, app, language, engine, model, status,
  started_at AS startedAt, duration_ms AS durationMs, end_reason AS endReason,
  speaker_names AS speakerNames, speaker_count AS speakerCount, sound_until AS soundUntil`;

const SEGMENT_COLUMNS = `
  id, call_id AS callId, track, start_ms AS startMs, end_ms AS endMs, text, speaker`;

const CALL_FIELDS = {
  status: "status",
  durationMs: "duration_ms",
  endReason: "end_reason",
  speakerNames: "speaker_names",
  speakerCount: "speaker_count",
  soundUntil: "sound_until",
};

class CallStore {
  /** @param {{ db: import("better-sqlite3").Database }} databaseManager */
  constructor(databaseManager) {
    this.databaseManager = databaseManager;
    this._foldOn = null;
  }

  get db() {
    const { db } = this.databaseManager;
    if (!db) throw new Error("Database not initialized");
    return db;
  }

  create({ app, language, engine, model, startedAt }) {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO calls (app, language, engine, model, started_at, status)
         VALUES (?, ?, ?, ?, ?, 'recording')`
      )
      .run(app, language, engine, model, startedAt);
    return this.get(Number(lastInsertRowid));
  }

  get(id) {
    const row = this.db.prepare(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = ?`).get(id);
    return row ? readCall(row) : null;
  }

  update(id, changes) {
    const entries = Object.entries(changes).map(([key, value]) => {
      if (!CALL_FIELDS[key]) throw new Error(`Unknown call field: ${key}`);
      return [CALL_FIELDS[key], key === "speakerNames" ? JSON.stringify(value) : value];
    });
    this.db
      .prepare(
        `UPDATE calls SET ${entries.map(([column]) => `${column} = ?`).join(", ")} WHERE id = ?`
      )
      .run(...entries.map(([, value]) => value), id);
  }

  delete(id) {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM call_segments WHERE call_id = ?").run(id);
      return this.db.prepare("DELETE FROM calls WHERE id = ?").run(id).changes > 0;
    })();
  }

  /**
   * Saved calls, newest first. With a query, only the calls where somebody said
   * it, each with the first line that matches and how many there are.
   */
  list(query = "") {
    const wanted = fold(query.trim());
    if (!wanted) {
      return this.db
        .prepare(
          `SELECT ${CALL_COLUMNS},
             (SELECT text FROM call_segments
              WHERE call_id = calls.id AND text IS NOT NULL ORDER BY start_ms, id LIMIT 1) AS excerpt
           FROM calls ORDER BY started_at DESC, id DESC`
        )
        .all()
        .map(readCall);
    }
    this._registerFold();
    const matches = this.db
      .prepare(
        `SELECT call_id AS callId, text FROM call_segments
         WHERE text IS NOT NULL AND instr(pt_fold(text), ?) > 0
         ORDER BY call_id, start_ms, id`
      )
      .all(wanted);
    const byCall = new Map();
    for (const { callId, text } of matches) {
      const found = byCall.get(callId);
      if (found) found.matches += 1;
      else byCall.set(callId, { excerpt: text, matches: 1 });
    }
    return this.list()
      .filter((call) => byCall.has(call.id))
      .map((call) => ({ ...call, ...byCall.get(call.id) }));
  }

  // SQLite lowers only A to Z, so "Ærø" would not find "ærø".
  _registerFold() {
    const { db } = this;
    if (this._foldOn === db) return;
    db.function("pt_fold", { deterministic: true }, fold);
    this._foldOn = db;
  }

  segments(callId) {
    return this.db
      .prepare(
        `SELECT ${SEGMENT_COLUMNS} FROM call_segments
         WHERE call_id = ? AND text IS NOT NULL ORDER BY start_ms, id`
      )
      .all(callId);
  }

  /** Lines that were heard but have no text yet. */
  unfinished(callId) {
    return this.db
      .prepare(
        `SELECT ${SEGMENT_COLUMNS} FROM call_segments
         WHERE call_id = ? AND text IS NULL ORDER BY start_ms, id`
      )
      .all(callId);
  }

  addSegment(callId, { track, startMs, endMs, text = null, speaker = null }) {
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO call_segments (call_id, track, start_ms, end_ms, text, speaker)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(callId, track, startMs, endMs, text, speaker);
    return { id: Number(lastInsertRowid), callId, track, startMs, endMs, text, speaker };
  }

  setText(id, text) {
    this.db.prepare("UPDATE call_segments SET text = ? WHERE id = ?").run(text, id);
  }

  removeSegment(id) {
    this.db.prepare("DELETE FROM call_segments WHERE id = ?").run(id);
  }

  dropUnfinished(callId) {
    return this.db
      .prepare("DELETE FROM call_segments WHERE call_id = ? AND text IS NULL")
      .run(callId).changes;
  }

  /**
   * Saves who said what, all of it or none of it.
   * @param {Array<{ id: number, speaker: number|null, parts?: object[] }>} lines
   *   `parts` replaces a line that turned out to hold more than one person
   */
  setSpeakers(callId, lines, { speakerCount, speakerNames }) {
    const set = this.db.prepare(
      "UPDATE call_segments SET speaker = ? WHERE id = ? AND call_id = ?"
    );
    this.db.transaction(() => {
      for (const { id, speaker, parts } of lines) {
        if (parts) {
          this.removeSegment(id);
          for (const part of parts) this.addSegment(callId, part);
        } else {
          set.run(speaker, id, callId);
        }
      }
      this.update(callId, { speakerCount, speakerNames });
    })();
  }

  /** Calls the app was still busy with when it closed. */
  open() {
    return this.db
      .prepare(`SELECT ${CALL_COLUMNS} FROM calls WHERE status IN ('recording', 'finishing')`)
      .all()
      .map(readCall);
  }

  lastEndMs(callId) {
    return (
      this.db
        .prepare("SELECT MAX(end_ms) AS endMs FROM call_segments WHERE call_id = ?")
        .get(callId).endMs || 0
    );
  }
}

function fold(text) {
  return typeof text === "string" ? text.toLocaleLowerCase() : "";
}

function readCall(row) {
  let speakerNames = {};
  try {
    speakerNames = JSON.parse(row.speakerNames) || {};
  } catch {
    // A name that cannot be read is shown as its number.
  }
  return { ...row, speakerNames };
}

module.exports = { CallStore };
