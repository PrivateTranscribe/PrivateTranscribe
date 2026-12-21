import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openHistoryDatabase } from "../fixtures/historyDatabase";

/** CallStore on the real history database, in a real SQLite file. */

const { CallStore } = require("../../../src/helpers/callStore");

let userData: string;
let manager: any;
let store: any;

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-call-store-"));
  manager = openHistoryDatabase(userData);
  store = new CallStore(manager);
});

afterEach(() => {
  manager?.db?.close();
  fs.rmSync(userData, { recursive: true, force: true });
});

const newCall = (startedAt = 1000) =>
  store.create({ app: "Discord", language: "da", engine: "whisper", model: "turbo", startedAt });

function say(callId: number, startMs: number, text: string | null, track = "them") {
  return store.addSegment(callId, { track, startMs, endMs: startMs + 900, text });
}

describe("saved calls", () => {
  it("keeps the lines in the order they were said, whichever side was written first", () => {
    const { id } = newCall();
    say(id, 5000, "Second", "you");
    say(id, 1000, "First");
    say(id, 9000, null);
    expect(store.segments(id).map((line: any) => line.text)).toEqual(["First", "Second"]);
    expect(store.unfinished(id).map((line: any) => line.startMs)).toEqual([9000]);
    expect(store.lastEndMs(id)).toBe(9900);
  });

  it("is still there after the app was closed", () => {
    const { id } = newCall();
    const line = say(id, 0, null);
    manager.db.close();
    manager = openHistoryDatabase(userData);
    store = new CallStore(manager);

    expect(store.open().map((call: any) => call.id)).toEqual([id]);
    store.setText(line.id, "Hej");
    store.update(id, { status: "done", durationMs: 900, endReason: "stopped" });
    expect(store.get(id)).toMatchObject({ status: "done", durationMs: 900, endReason: "stopped" });
    expect(store.open()).toEqual([]);
    expect(store.list()[0]).toMatchObject({ id, excerpt: "Hej", speakerNames: {} });
  });

  it("finds Danish letters whatever their case, and shows the line that matched", () => {
    const older = newCall(1000);
    const newer = newCall(2000);
    say(older.id, 0, "Vi ses i morgen");
    say(older.id, 2000, "ÆRØ er en ø");
    say(older.id, 4000, "Ja, Ærø");
    say(newer.id, 0, "Noget helt andet 100% sikkert");

    expect(store.list("ærø")).toMatchObject([{ id: older.id, excerpt: "ÆRØ er en ø", matches: 2 }]);
    expect(store.list("%").map((call: any) => call.id)).toEqual([newer.id]);
    expect(store.list("  ").map((call: any) => call.id)).toEqual([newer.id, older.id]);
    expect(store.list("findes ikke")).toEqual([]);
  });

  it("deletes a call with its lines and leaves the others", () => {
    const gone = newCall();
    const kept = newCall();
    say(gone.id, 0, "væk");
    say(kept.id, 0, "her");
    expect(store.delete(gone.id)).toBe(true);
    expect(store.delete(gone.id)).toBe(false);
    expect(store.get(gone.id)).toBeNull();
    expect(store.segments(gone.id)).toEqual([]);
    expect(store.segments(kept.id)).toHaveLength(1);
  });

  it("saves who spoke, and replaces a line that held two people", () => {
    const { id } = newCall();
    const one = say(id, 0, "Hej med dig");
    const two = say(id, 2000, "Er du der ja");
    store.setSpeakers(
      id,
      [
        { id: one.id, speaker: 0 },
        {
          id: two.id,
          speaker: 0,
          parts: [
            { track: "them", startMs: 2000, endMs: 2500, text: "Er du der", speaker: 0 },
            { track: "them", startMs: 2500, endMs: 2900, text: "Ja", speaker: 1 },
          ],
        },
      ],
      { speakerCount: 2, speakerNames: { 1: "Mads" } }
    );
    expect(store.segments(id).map((line: any) => [line.speaker, line.text])).toEqual([
      [0, "Hej med dig"],
      [0, "Er du der"],
      [1, "Ja"],
    ]);
    expect(store.get(id)).toMatchObject({ speakerCount: 2, speakerNames: { 1: "Mads" } });
  });

  it("refuses a field it does not know instead of writing it into the statement", () => {
    const { id } = newCall();
    expect(() => store.update(id, { "status = 'x' --": 1 })).toThrow("Unknown call field");
  });
});
