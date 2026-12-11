import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The mic-watch helper walks the audio sessions once a second. It used to run
 * for everyone from launch, although only muting a call while dictating reads
 * it, and that setting is off by default. It now starts only for someone who
 * turned the setting on, or once something asks which voice apps are in a call.
 * start() is stubbed: these tests never spawn the helper.
 */

const { MicWatcher } = require("../../../src/helpers/micWatcher");

function watcher() {
  const w = new MicWatcher();
  w.isSupported = true;
  const start = vi.spyOn(w, "start").mockImplementation(() => {
    const child = new EventEmitter();
    w.process = child;
    return true;
  });
  return { w, start };
}

const page = (setting: string | null) => ({
  executeJavaScript: vi.fn(
    async (code: string) => code.includes("muteVoiceCallOnRecord") && setting === "true"
  ),
});

afterEach(() => {
  vi.useRealTimers();
});

describe("starting the mic-watch helper", () => {
  it("leaves it off while muting a call is off", async () => {
    const { w, start } = watcher();

    await expect(w.startIfVoiceMuteOn(page(null))).resolves.toBe(false);
    await expect(w.startIfVoiceMuteOn(page("false"))).resolves.toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("starts it when muting a call is on", async () => {
    const { w, start } = watcher();

    await expect(w.startIfVoiceMuteOn(page("true"))).resolves.toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("leaves it off when the page cannot be read or there is no page", async () => {
    const { w, start } = watcher();
    const broken = { executeJavaScript: vi.fn().mockRejectedValue(new Error("crashed")) };

    await expect(w.startIfVoiceMuteOn(broken)).resolves.toBe(false);
    await expect(w.startIfVoiceMuteOn(null)).resolves.toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("starts it once something asks which voice apps are in a call", () => {
    const { w, start } = watcher();

    expect(w.getActiveApps()).toEqual([]);
    expect(w.getActiveApps()).toEqual([]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("never starts it again after it was stopped or given up on", () => {
    const stopped = watcher();
    stopped.w.stop();
    stopped.w.getActiveApps();
    expect(stopped.start).not.toHaveBeenCalled();

    const gaveUp = watcher();
    gaveUp.w.gaveUp = true;
    gaveUp.w.getActiveApps();
    expect(gaveUp.start).not.toHaveBeenCalled();
  });
});

describe("waiting for the helper's first look", () => {
  it("starts the helper and resolves once it prints its first session list", async () => {
    const { w, start } = watcher();

    const first = w.whenFirstReading(1500);
    expect(start).toHaveBeenCalledTimes(1);
    w._consume('{"sessions":[{"pid":1,"name":"discord.exe","active":true}]}\n');
    await expect(first).resolves.toBe(true);
    await expect(w.whenFirstReading(1500)).resolves.toBe(true);
    expect(w.getActiveApps()).toHaveLength(1);
  });

  it("gives up after the timeout", async () => {
    vi.useFakeTimers();
    const { w } = watcher();

    const first = w.whenFirstReading(1500);
    await vi.advanceTimersByTimeAsync(1499);
    let settled = false;
    first.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toBe(false);
  });

  it("resolves at once when the helper was given up on", async () => {
    const { w, start } = watcher();
    w.gaveUp = true;

    await expect(w.whenFirstReading(1500)).resolves.toBe(false);
    expect(start).not.toHaveBeenCalled();
  });
});
