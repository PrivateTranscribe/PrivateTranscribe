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

const DISCORD = { pid: 70, processes: ["discord"], id: "discord", label: "Discord" };
const CHROME = { pid: 80, processes: ["chrome"], id: null, label: "Google Chrome" };
const danish = { app: DISCORD.pid, language: "da" };

const recorder = (onStart: (self: any) => void = () => {}) => {
  const self: any = new EventEmitter();
  self.start = vi.fn(() => onStart(self));
  self.stop = vi.fn();
  self.restart = vi.fn();
  return self;
};

function setup({
  plan = {},
  appStart = null as any,
  diarization = {} as any,
  apps = [DISCORD, CHROME],
} = {}) {
  const micWatcher: any = Object.assign(new EventEmitter(), {
    process: {},
    readings: 1,
    activeApps: [] as any[],
    sessions: [] as any[],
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
    listApps: async () => apps,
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
    const { ok, callId } = await manager.start(danish);
    expect(ok).toBe(true);
    expect(manager.getState()).toMatchObject({ status: "recording", call: { app: "Discord" } });
    expect(app.start).toHaveBeenCalledWith({ pid: DISCORD.pid });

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
    await expect(notRunning.manager.start(danish)).resolves.toEqual({
      ok: false,
      code: "app-not-running",
    });
    expect(notRunning.manager.list()).toEqual([]);
    expect(notRunning.manager.getState().status).toBe("idle");

    const silent = setup();
    const { callId } = await silent.manager.start(danish);
    await silent.manager.stop();
    expect(silent.manager.list()).toEqual([]);
    expect(has(callId)).toBe(false);
  });

  it("follows any app that uses sound, and only those", async () => {
    const { manager, app, micWatcher } = setup();
    await expect(manager.start({ app: 99, language: "da" })).resolves.toEqual({
      ok: false,
      code: "app-not-running",
    });
    micWatcher.sessions = [{ pid: 81, name: "chrome.exe", active: true }];
    const { callId } = await manager.start({ app: CHROME.pid, language: "da" });
    expect(app.start).toHaveBeenCalledWith({ pid: CHROME.pid });
    expect(manager.get(callId).call.app).toBe("Google Chrome");

    const { isAppOnMic } = manager._session;
    expect(isAppOnMic()).toBe(true);
    micWatcher.sessions = [{ pid: 70, name: "Discord", active: true }];
    expect(isAppOnMic()).toBe(false);
    micWatcher.readings = 0;
    expect(isAppOnMic()).toBeNull();
  });

  it("knows the call is over when Teams was picked before it opened its call process", async () => {
    // Only the names Teams plays sound under at Start are in `processes`.
    const teams = { pid: 90, processes: ["ms-teams"], id: "teams", label: "Microsoft Teams" };
    const { manager, micWatcher } = setup({ apps: [teams] });
    await manager.start({ ...danish, app: teams.pid });
    const { isAppOnMic } = manager._session;
    micWatcher.sessions = [{ pid: 91, name: "ms-teams_modulehost", active: true }];
    expect(isAppOnMic()).toBe(true);
    micWatcher.sessions = [
      { pid: 91, name: "ms-teams_modulehost", active: false },
      { pid: 70, name: "Discord", active: true },
    ];
    expect(isAppOnMic()).toBe(false);
  });

  it("can start the next call when one could not be opened", async () => {
    const { manager } = setup();
    fs.writeFileSync(callsDir, "a file where the folder should be");
    await expect(manager.start(danish)).resolves.toEqual({
      ok: false,
      code: "capture-failed",
    });
    expect(manager.getState().status).toBe("idle");
    expect(manager.list()).toEqual([]);
    fs.rmSync(callsDir);
    await expect(manager.start(danish)).resolves.toMatchObject({ ok: true });
  });

  it("says which thing is missing instead of starting", async () => {
    const noModel = setup({ plan: { ready: false } });
    await expect(noModel.manager.start(danish)).resolves.toEqual({
      ok: false,
      code: "model-missing",
    });

    const { manager } = setup();
    await manager.start(danish);
    await expect(manager.start(danish)).resolves.toEqual({ ok: false, code: "busy" });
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

  it("gives each line a number and deals a line with two people out to both", async () => {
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
      ["them", 0, "alt godt"],
    ]);
    expect(has(id, "speech.wav")).toBe(false);
    expect(manager.getState().naming).toBeNull();

    expect(manager.renameSpeaker(id, 1, "  Mads ").speakerNames).toEqual({ 1: "Mads" });
    expect(manager.renameSpeaker(id, 1, " ").speakerNames).toEqual({});
  });

  it("keeps a line whole when a part of it cannot be heard", async () => {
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

  it("hears the whole line first when the language of the call was found by itself", async () => {
    const { manager, engine } = setup({ diarization: twoPeople });
    const id = savedCall(manager, lines);
    manager.store.db.prepare("UPDATE calls SET language = 'auto' WHERE id = ?").run(id);
    await manager.nameSpeakers(id, { spokenLanguages: ["da", "en"] });
    const heard = engine.transcribe.mock.calls as any[];
    expect(heard.map(([pcm]) => pcm.length / 32)).toEqual([4000, expect.any(Number), 2000]);
    expect(heard[0][1].language.candidates).toEqual(["da", "en"]);
    expect(heard[1][1].language).toBe(heard[0][1].language);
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
  const discord = { id: "discord", label: "Discord" };
  const zoom = { id: "zoom", label: "Zoom" };

  it("asks once per call, and only while the offer is on", async () => {
    const { manager, micWatcher, notify, openCallsPage } = setup();
    const change = (...activeApps: any[]) => {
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
    expect(manager.getState().startRequested).toBe(true);
    await expect(manager.takeStartRequest()).resolves.toBe(DISCORD.pid);
    await expect(manager.takeStartRequest()).resolves.toBeNull();

    // Clicked after the call was over: the page opens and nothing starts.
    change();
    notify.mock.calls[0][0].onClick();
    expect(openCallsPage).toHaveBeenCalledTimes(2);
    await expect(manager.takeStartRequest()).resolves.toBeNull();

    change(discord);
    expect(notify).toHaveBeenCalledTimes(2);

    manager.setOffers(false);
    change();
    change(discord);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it("names the app, and asks about a second one while the first goes on", async () => {
    const { manager, micWatcher, notify } = setup();
    manager.setOffers(true);
    for (const activeApps of [[discord], [discord, zoom], [discord, zoom]]) {
      micWatcher.activeApps = activeApps;
      micWatcher.emit("change", { activeApps });
    }
    expect(notify.mock.calls.map(([{ title }]: any[]) => title)).toEqual([
      "You're in a Discord call",
      "You're in a Zoom call",
    ]);
  });

  it("keeps quiet while a call is being written down", async () => {
    const { manager, micWatcher, notify } = setup();
    manager.setOffers(true);
    await manager.start(danish);
    micWatcher.activeApps = [discord];
    micWatcher.emit("change", {});
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("deleting a call", () => {
  it("takes the text and the sound, and leaves the call being recorded alone", async () => {
    const { manager } = setup();
    const id = savedCall(manager, [{ startMs: 0, text: "Hej" }]);
    expect(manager.delete(id)).toBe(true);
    expect(manager.get(id)).toBeNull();
    expect(has(id)).toBe(false);

    const { callId } = await manager.start(danish);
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
    const { callId } = await manager.start(danish);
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
