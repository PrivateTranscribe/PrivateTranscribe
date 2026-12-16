import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

/**
 * Muting a call while dictating holds the voice app's mute key from the start
 * of a dictation to its end. The mic watcher now starts only when the feature
 * is used, so a start waits for the watcher's first look; a stop during that
 * wait must win, or the call stays muted after the dictation ended.
 */

const { createVoiceMuteDictation } = require("../../../src/helpers/voiceMuteDictation");
const { VoiceMuter } = require("../../../src/helpers/voiceMuter");

function setup({ apps = ["discord"] } = {}) {
  let firstReading: (value: boolean) => void = () => {};
  const micWatcher = {
    whenFirstReading: vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          firstReading = resolve;
        })
    ),
    getActiveApps: vi.fn(() => apps),
  };
  const voiceMuter = {
    hold: vi.fn(async () => true),
    release: vi.fn(async () => false),
  };
  const logger = { warn: vi.fn() };
  const dictation = createVoiceMuteDictation({ micWatcher, voiceMuter, logger });
  return { dictation, micWatcher, voiceMuter, firstReading: (v = true) => firstReading(v) };
}

describe("muting a call while dictating", () => {
  it("holds the key once the watcher has looked and a voice app is in a call", async () => {
    const { dictation, voiceMuter, firstReading } = setup();

    const started = dictation.start({ key: "F13" });
    expect(voiceMuter.hold).not.toHaveBeenCalled();
    firstReading();

    await expect(started).resolves.toMatchObject({ muted: true, reason: "held" });
    expect(voiceMuter.hold).toHaveBeenCalledWith("F13");
  });

  it("never holds the key when the dictation stopped while the watcher was still looking", async () => {
    const { dictation, voiceMuter, firstReading } = setup();

    const started = dictation.start({ key: "F13" });
    await dictation.stop();
    firstReading();

    await expect(started).resolves.toEqual({ muted: false, reason: "stopped" });
    expect(voiceMuter.hold).not.toHaveBeenCalled();
  });

  it("keeps the next dictation muted when the last one stopped while its key went down", async () => {
    // The real muter with a stand-in helper exe that, like the real one, says
    // "held" once the key is down and reads its release line only then.
    const helpers: EventEmitter[] = [];
    const fakeSpawn = () => {
      const child: any = new EventEmitter();
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      let closed = false;
      let held = false;
      let releaseWanted = false;
      const close = () => {
        if (closed) return;
        closed = true;
        setTimeout(() => child.emit("close", 0), 5);
      };
      const wantRelease = () => {
        releaseWanted = true;
        if (held) setTimeout(close, 5);
      };
      child.stdin = Object.assign(new EventEmitter(), {
        writableEnded: false,
        write: (text: string) => {
          if (String(text).includes("release")) wantRelease();
          return true;
        },
        end: wantRelease,
      });
      child.kill = close;
      child.isUp = () => held && !closed;
      setTimeout(() => {
        if (closed) return;
        held = true;
        child.stdout.emit("data", "held\n");
        if (releaseWanted) setTimeout(close, 5);
      }, 60);
      helpers.push(child);
      return child;
    };
    const voiceMuter = new VoiceMuter({ spawn: fakeSpawn, resolveExecutable: () => "fake.exe" });
    voiceMuter.isSupported = true;
    const micWatcher = { whenFirstReading: async () => true, getActiveApps: () => ["discord"] };
    const dictation = createVoiceMuteDictation({ micWatcher, voiceMuter, logger: { warn() {} } });
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const first = dictation.start({ key: "F13" });
    await wait(10);
    const firstStop = dictation.stop();
    await wait(10);
    const second = dictation.start({ key: "F13" });
    const [, secondResult] = await Promise.all([first, second, firstStop]);
    await wait(200);

    expect(secondResult).toMatchObject({ muted: true, reason: "held" });
    expect(voiceMuter.isMuted()).toBe(true);
    expect(helpers.filter((helper: any) => helper.isUp())).toHaveLength(1);

    await dictation.stop();
    expect(voiceMuter.isMuted()).toBe(false);
  });

  it("reads a watcher that never looked as no call, as before", async () => {
    const { dictation, voiceMuter, firstReading } = setup({ apps: [] });

    const started = dictation.start({ key: "F13" });
    firstReading(false);

    await expect(started).resolves.toEqual({ muted: false, reason: "no-call" });
    expect(voiceMuter.hold).not.toHaveBeenCalled();
  });

  it("holds nothing outside a call", async () => {
    const { dictation, voiceMuter, firstReading } = setup({ apps: [] });

    const started = dictation.start({ key: "F13" });
    firstReading(false);

    await expect(started).resolves.toEqual({ muted: false, reason: "no-call" });
    expect(voiceMuter.hold).not.toHaveBeenCalled();
  });

  it("asks nothing of the watcher without a key", async () => {
    const { dictation, micWatcher } = setup();

    await expect(dictation.start({ key: "  " })).resolves.toEqual({
      muted: false,
      reason: "no-key",
    });
    expect(micWatcher.whenFirstReading).not.toHaveBeenCalled();
  });
});
