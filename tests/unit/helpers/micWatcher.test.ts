import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The mic-watch helper walks the audio sessions once a second. It used to run
 * for everyone from launch, although only muting a call while dictating reads
 * it, and that setting is off by default. It now starts only for someone who
 * turned the setting on, when the setting cannot be read, or once something
 * asks which voice apps are in a call; turning the setting off stops it.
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

  it("starts it as before when the setting cannot be read", async () => {
    const broken = watcher();
    const crashed = { executeJavaScript: vi.fn().mockRejectedValue(new Error("crashed")) };
    await expect(broken.w.startIfVoiceMuteOn(crashed)).resolves.toBe(true);
    expect(broken.start).toHaveBeenCalledTimes(1);

    const noPage = watcher();
    await expect(noPage.w.startIfVoiceMuteOn(null)).resolves.toBe(true);
    expect(noPage.start).toHaveBeenCalledTimes(1);
  });

  it("follows the setting while the app runs, with no restart", () => {
    const { w, start } = watcher();

    w.setEnabled(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(w.process).not.toBeNull();

    w.setEnabled(false);
    expect(w.process).toBeNull();
    // Off stays off, even when Settings or a dictation asks.
    w.getActiveApps();
    expect(start).toHaveBeenCalledTimes(1);

    w.setEnabled(true);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("runs while muting a call or writing one down still needs it", async () => {
    const { w, start } = watcher();

    await w.startIfVoiceMuteOn(page("true"));
    w.setEnabled(true, "call");
    w.setEnabled(false, "call");
    expect(w.process).not.toBeNull();

    w.setEnabled(true, "call");
    w.setEnabled(false);
    expect(w.process).not.toBeNull();

    w.setEnabled(false, "call");
    expect(w.process).toBeNull();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("gives a helper it had given up on a fresh try when the setting is turned on", () => {
    const { w, start } = watcher();
    w.gaveUp = true;

    w.setEnabled(true);
    expect(start).toHaveBeenCalledTimes(1);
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

  it("resolves, never rejects, when the helper cannot start", async () => {
    const w = new MicWatcher();
    w.isSupported = true;
    vi.spyOn(w, "start").mockImplementation(() => {
      throw new Error("spawn failed");
    });

    await expect(w.whenFirstReading(1500)).resolves.toBe(false);
  });

  it("resolves at once when the helper was given up on", async () => {
    const { w, start } = watcher();
    w.gaveUp = true;

    await expect(w.whenFirstReading(1500)).resolves.toBe(false);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("turning call muting off and on quickly", () => {
  it("leaves exactly one live helper, which off can stop", () => {
    vi.useFakeTimers();
    const children: any[] = [];
    const fakeSpawn = () => {
      const child: any = new EventEmitter();
      child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      child.alive = true;
      // A killed helper takes a moment to close, as a real process does.
      child.kill = () => {
        setTimeout(() => {
          child.alive = false;
          child.emit("close", null);
        }, 50);
      };
      children.push(child);
      return child;
    };
    const w = new MicWatcher({ spawn: fakeSpawn, resolveExecutable: () => "fake.exe" });
    w.isSupported = true;

    w.setEnabled(true);
    w.setEnabled(false);
    w.setEnabled(true);
    // The first helper's late output and close must not count as the second's.
    children[0].stdout.emit("data", '{"sessions":[{"pid":1,"name":"discord.exe","active":true}]}');
    children[0].stdout.emit("data", "\n");
    vi.advanceTimersByTime(60_000);

    expect(children.filter((child) => child.alive)).toHaveLength(1);
    expect(w.process).toBe(children[1]);
    expect(w.getActiveApps()).toEqual([]);

    w.setEnabled(false);
    vi.advanceTimersByTime(100);
    expect(children.filter((child) => child.alive)).toHaveLength(0);
  });
});
