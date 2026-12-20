import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openHistoryDatabase } from "../fixtures/historyDatabase";

const { CallManager, SOUND_KEPT_MS } = require("../../../src/helpers/callManager");

/** The manager on a real database and real sound files, with stand-in engines. */

let userData: string;
let callsDir: string;
let database: any;
let now: number;
const managers: any[] = [];

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "pt-call-manager-"));
  callsDir = path.join(userData, "calls");
  database = openHistoryDatabase(userData);
  now = 1_000_000;
});

afterEach(() => {
  for (const manager of managers.splice(0)) manager.shutdown();
  database.db.close();
  fs.rmSync(userData, { recursive: true, force: true });
});

const recorder = (onStart: (self: any) => void = () => {}) => {
  const self: any = new EventEmitter();
  self.start = vi.fn(() => onStart(self));
  self.stop = vi.fn();
  self.restart = vi.fn();
  return self;
};

function setup({ plan = {}, appStart = null as any, diarization = {} as any } = {}) {
  const micWatcher: any = Object.assign(new EventEmitter(), {
    process: {},
    readings: 1,
    activeApps: [] as any[],
    setEnabled: vi.fn(),
  });
  const engine = {
    plan: vi.fn(() => ({ ready: true, engine: "whisper", model: "turbo", live: true, ...plan })),
    warm: vi.fn(async () => {}),
    keepsUp: () => true,
    hasOtherModel: () => false,
    transcribe: vi.fn(async () => "ord"),
  };
  const speech: any = Object.assign(recorder(), {
    close: vi.fn(),
    feed: vi.fn(),
    cut: vi.fn(),
    flush: vi.fn(async () => {}),
  });
  const app = recorder(
    appStart || ((self: any) => queueMicrotask(() => self.emit("started", { pid: 1 })))
  );
  const notify = vi.fn();
  const openCallsPage = vi.fn();
  const manager = new CallManager({
    databaseManager: database,
    whisperManager: {
      diarizationManager: {
        getModelStatus: () => ({ ready: true }),
        diarizeWavFileInWorker: vi.fn(async () => ({ segments: [] })),
        ...diarization,
      },
    },
    parakeetManager: {},
    micWatcher,
    createMic: () => recorder(),
    callsDir,
    notify,
    openCallsPage,
    engine,
    createAppAudio: () => app,
    createSpeech: () => speech,
    isSupported: () => true,
    now: () => now,
    logger: { debug() {}, warn() {}, error() {} },
  });
  managers.push(manager);
  return { manager, engine, speech, app, micWatcher, notify, openCallsPage };
}

/** A saved call with both sound files and the given lines. */
function savedCall(manager: any, lines: any[], changes: object = {}) {
  const { id } = manager.store.create({
    app: "Discord",
    language: "da",
    engine: "whisper",
    model: "turbo",
    startedAt: now,
  });
  fs.mkdirSync(path.join(callsDir, String(id)), { recursive: true });
  for (const track of ["you", "them"]) {
    fs.writeFileSync(path.join(callsDir, String(id), `${track}.pcm`), Buffer.alloc(32 * 20_000, 1));
  }
  for (const line of lines) {
    manager.store.addSegment(id, {
      track: "them",
      endMs: line.startMs + (line.lasts || 1000),
      ...line,
    });
  }
  manager.store.update(id, { status: "done", soundUntil: now + SOUND_KEPT_MS, ...changes });
  return id;
}

const has = (id: number, file = "") => fs.existsSync(path.join(callsDir, String(id), file));

describe("recording a call", () => {
  it("saves it, deletes the user's own sound at once and keeps the others' for a day", async () => {
    const { manager, speech, app } = setup();
    manager.init();
    const { ok, callId } = await manager.start({ language: "da" });
    expect(ok).toBe(true);
    expect(manager.getState()).toMatchObject({ status: "recording", app: "Discord" });

    app.emit("data", Buffer.alloc(32 * 2000, 1));
    speech.emit("speech", { track: "them", start: 0, end: 16_000 });
    await manager.stop();
    await vi.waitFor(() => expect(manager.getState().status).toBe("idle"));

    const saved = manager.get(callId);
    const endedAt = saved.call.startedAt + saved.call.durationMs;
    expect(saved.call).toMatchObject({ status: "done", soundUntil: endedAt + SOUND_KEPT_MS });
    expect(saved.lines.map((line: any) => line.text)).toEqual(["ord"]);
    expect([has(callId, "you.pcm"), has(callId, "them.pcm")]).toEqual([false, true]);

    now = endedAt + SOUND_KEPT_MS - 1;
    manager.sweep();
    expect(has(callId)).toBe(true);
    now += 1;
    manager.sweep();
    expect(has(callId)).toBe(false);
    expect(manager.get(callId)).toMatchObject({
      call: { soundUntil: null },
      lines: [{ text: "ord" }],
    });
  });

  it("saves nothing when the app is not running, or nobody said a word", async () => {
    const notRunning = setup({
      appStart: (self: any) =>
        queueMicrotask(() => self.emit("failed", { step: "find", code: "not-running" })),
    });
    await expect(notRunning.manager.start({ language: "da" })).resolves.toEqual({
      ok: false,
      code: "app-not-running",
    });
    expect(notRunning.manager.list()).toEqual([]);
    expect(notRunning.manager.getState().status).toBe("idle");

    const silent = setup();
    const { callId } = await silent.manager.start({ language: "da" });
    await silent.manager.stop();
    expect(silent.manager.list()).toEqual([]);
    expect(has(callId)).toBe(false);
  });

  it("can start the next call when one could not be opened", async () => {
    const { manager } = setup();
    fs.writeFileSync(callsDir, "a file where the folder should be");
    await expect(manager.start({ language: "da" })).resolves.toEqual({
      ok: false,
      code: "capture-failed",
    });
    expect(manager.getState().status).toBe("idle");
    expect(manager.list()).toEqual([]);
    fs.rmSync(callsDir);
    await expect(manager.start({ language: "da" })).resolves.toMatchObject({ ok: true });
  });

  it("says which thing is missing instead of starting", async () => {
    const noModel = setup({ plan: { ready: false } });
    await expect(noModel.manager.start({ language: "da" })).resolves.toEqual({
      ok: false,
      code: "model-missing",
    });

    const { manager } = setup();
    await manager.start({ language: "da" });
    await expect(manager.start({ language: "da" })).resolves.toEqual({ ok: false, code: "busy" });
  });
});

describe("a call the app was closed in the middle of", () => {
  it("can be finished afterwards, while its sound is there", async () => {
    const { manager, engine } = setup();
    const id = savedCall(
      manager,
      [
        { startMs: 0, text: "Først" },
        { startMs: 2000, text: null },
      ],
      { status: "recording", soundUntil: null }
    );
    manager.init();
    expect(manager.get(id)).toMatchObject({
      call: { status: "interrupted", endReason: "app-quit", durationMs: 3000 },
      unfinished: 1,
    });
    expect(has(id, "you.pcm")).toBe(true);

    expect(manager.finishText(id)).toEqual({ ok: true });
    await vi.waitFor(() => expect(manager.get(id).call.status).toBe("done"));
    expect(manager.get(id).lines.map((line: any) => line.text)).toEqual(["Først", "ord"]);
    expect(engine.transcribe).toHaveBeenCalledTimes(1);
    expect(manager.getState().status).toBe("idle");
    expect(has(id, "you.pcm")).toBe(false);
  });

  it("drops a line nobody can write any more when the sound goes", () => {
    const { manager } = setup();
    const id = savedCall(
      manager,
      [
        { startMs: 0, text: "Først" },
        { startMs: 2000, text: null },
      ],
      { status: "interrupted" }
    );
    expect(manager.deleteSound(id)).toBe(true);
    expect(manager.get(id)).toMatchObject({ call: { status: "done" }, unfinished: 0 });
    expect(has(id)).toBe(false);
  });

  it("removes sound that belongs to no saved call", () => {
    const { manager } = setup();
    fs.mkdirSync(path.join(callsDir, "999"), { recursive: true });
    manager.sweep();
    expect(has(999)).toBe(false);
  });
});

describe("naming the speakers", () => {
  const twoPeople = {
    diarizeWavFileInWorker: vi.fn(async () => ({
      segments: [
        { start: 0, end: 1, speaker: "0" },
        { start: 1.5, end: 3.5, speaker: "1" },
        { start: 3.5, end: 5.5, speaker: "0" },
      ],
    })),
  };
  const lines = [
    { startMs: 0, text: "Hej", lasts: 1000 },
    { startMs: 10_000, text: "Hvad så alt godt", lasts: 4000 },
    { startMs: 1000, text: "Mig selv", track: "you" },
  ];

  it("gives each line a number and writes a line with two people again in parts", async () => {
    const { manager, engine } = setup({ diarization: twoPeople });
    const id = savedCall(manager, lines);
    engine.transcribe
      .mockResolvedValueOnce("Hvad så")
      .mockImplementationOnce(async () => {
        manager.setDictation({ recording: true });
        setTimeout(() => manager.setDictation(), 1);
        throw new Error("the server was stopped for a dictation");
      })
      .mockResolvedValueOnce("Alt godt");

    await expect(manager.nameSpeakers(id)).resolves.toEqual({ ok: true, speakerCount: 2 });
    expect(manager.get(id).lines.map((l: any) => [l.track, l.speaker, l.text])).toEqual([
      ["them", 0, "Hej"],
      ["you", null, "Mig selv"],
      ["them", 1, "Hvad så"],
      ["them", 0, "Alt godt"],
    ]);
    expect(has(id, "speech.wav")).toBe(false);
    expect(manager.getState().naming).toBeNull();

    expect(manager.renameSpeaker(id, 1, "  Mads ").speakerNames).toEqual({ 1: "Mads" });
    expect(manager.renameSpeaker(id, 1, " ").speakerNames).toEqual({});
  });

  it("keeps a line whole when a part of it cannot be written", async () => {
    const { manager, engine } = setup({ diarization: twoPeople });
    const id = savedCall(manager, lines);
    engine.transcribe.mockResolvedValueOnce("Hvad så").mockRejectedValueOnce(new Error("crash"));
    await expect(manager.nameSpeakers(id)).resolves.toMatchObject({ ok: true });
    expect(manager.get(id).lines.map((l: any) => l.text)).toEqual([
      "Hej",
      "Mig selv",
      "Hvad så alt godt",
    ]);
  });

  it("needs no engine when there was only one other person", async () => {
    const diarizeWavFileInWorker = vi.fn();
    const { manager } = setup({ diarization: { diarizeWavFileInWorker } });
    const id = savedCall(manager, lines);
    await expect(manager.nameSpeakers(id, { count: 1 })).resolves.toMatchObject({
      speakerCount: 1,
    });
    expect(diarizeWavFileInWorker).not.toHaveBeenCalled();
  });

  it("changes nothing when it is cancelled, and says when the sound is gone", async () => {
    const { manager } = setup({
      diarization: {
        diarizeWavFileInWorker: (_file: string, { signal }: any) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(new Error("cancelled")))
          ),
      },
    });
    const id = savedCall(manager, lines);
    const naming = manager.nameSpeakers(id);
    expect(manager.getState().naming).toMatchObject({ callId: id });
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.cancelNaming();
    await expect(naming).resolves.toEqual({ ok: false, code: "cancelled" });
    expect(manager.get(id).lines.every((l: any) => l.speaker === null)).toBe(true);

    manager.deleteSound(id);
    await expect(manager.nameSpeakers(id)).resolves.toEqual({ ok: false, code: "sound-deleted" });
  });
});

describe("offering to write down a call", () => {
  const discord = [{ id: "discord", label: "Discord" }];

  it("asks once per call, and only while the offer is on", () => {
    const { manager, micWatcher, notify, openCallsPage } = setup();
    const change = (activeApps: any[]) => {
      micWatcher.activeApps = activeApps;
      micWatcher.emit("change", { activeApps });
    };
    change(discord);
    expect(notify).not.toHaveBeenCalled();

    manager.setOffers(true);
    expect(micWatcher.setEnabled).toHaveBeenLastCalledWith(true, "calls");
    change(discord);
    change(discord);
    expect(notify).toHaveBeenCalledTimes(1);

    notify.mock.calls[0][0].onClick();
    expect(openCallsPage).toHaveBeenCalledTimes(1);
    expect([manager.takeStartRequest(), manager.takeStartRequest()]).toEqual([true, false]);

    // Clicked after the call was over: the page opens and nothing starts.
    change([]);
    notify.mock.calls[0][0].onClick();
    expect(openCallsPage).toHaveBeenCalledTimes(2);
    expect(manager.takeStartRequest()).toBe(false);

    change(discord);
    expect(notify).toHaveBeenCalledTimes(2);

    manager.setOffers(false);
    change([]);
    change(discord);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

describe("deleting a call", () => {
  it("takes the text and the sound, and leaves the call being recorded alone", async () => {
    const { manager } = setup();
    const id = savedCall(manager, [{ startMs: 0, text: "Hej" }]);
    expect(manager.delete(id)).toBe(true);
    expect(manager.get(id)).toBeNull();
    expect(has(id)).toBe(false);

    const { callId } = await manager.start({ language: "da" });
    expect(manager.delete(callId)).toBe(false);
    expect(manager.get(callId)).not.toBeNull();
  });

  it("deletes nothing for anything but the number of a saved call", async () => {
    const { manager } = setup();
    const id = savedCall(manager, [{ startMs: 0, text: "Hej" }]);
    for (const other of ["", ".", "..", `${id}/..`, String(id), -1, 0.5, null, undefined, {}]) {
      expect(manager.delete(other)).toBe(false);
      expect(manager.deleteSound(other)).toBe(false);
      expect(await manager.nameSpeakers(other)).toEqual({ ok: false, code: "sound-deleted" });
    }
    expect(manager.delete(id + 1)).toBe(false);
    expect(has(id, "them.pcm")).toBe(true);
    expect(manager.list()).toHaveLength(1);
  });

  it("also stops the writing of a call that is over", async () => {
    const { manager, engine, speech, app } = setup({ plan: { live: false } });
    let finish: (text: string) => void = () => {};
    engine.transcribe.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { callId } = await manager.start({ language: "da" });
    app.emit("data", Buffer.alloc(32 * 2000, 1));
    speech.emit("speech", { track: "them", start: 0, end: 16_000 });
    await manager.stop();
    await vi.waitFor(() => expect(engine.transcribe).toHaveBeenCalled());
    expect(manager.getState().status).toBe("finishing");

    expect(manager.delete(callId)).toBe(true);
    finish("for sent");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(manager.get(callId)).toBeNull();
    expect(has(callId)).toBe(false);
    expect(manager.getState().status).toBe("idle");
  });
});
