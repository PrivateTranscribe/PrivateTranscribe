import { describe, expect, it, vi } from "vitest";

/**
 * Muting a call while dictating holds the voice app's mute key from the start
 * of a dictation to its end. The mic watcher now starts only when the feature
 * is used, so a start waits for the watcher's first look; a stop during that
 * wait must win, or the call stays muted after the dictation ended.
 */

const { createVoiceMuteDictation } = require("../../../src/helpers/voiceMuteDictation");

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

  it("releases a key that went down after the dictation had stopped", async () => {
    const { dictation, voiceMuter, firstReading } = setup();
    let keyDown: (held: boolean) => void = () => {};
    voiceMuter.hold.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          keyDown = resolve;
        })
    );

    const started = dictation.start({ key: "F13" });
    firstReading();
    await vi.waitFor(() => expect(voiceMuter.hold).toHaveBeenCalled());
    // Stop runs while the key is still going down, so it has nothing to release yet.
    await dictation.stop();
    expect(voiceMuter.release).toHaveBeenCalledTimes(1);
    keyDown(true);

    await expect(started).resolves.toEqual({ muted: false, reason: "stopped" });
    expect(voiceMuter.release).toHaveBeenCalledTimes(2);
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
