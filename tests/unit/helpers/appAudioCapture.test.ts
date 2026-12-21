import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const { AppAudioCapture } = require("../../../src/helpers/appAudioCapture");

/** Stands in for windows-app-audio.exe. */
function helper() {
  const child: any = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { end: vi.fn(), on: vi.fn() };
  child.kill = vi.fn();
  return child;
}

function capture(child = helper()) {
  const spawn = vi.fn(() => child);
  const audio = new AppAudioCapture({
    spawn,
    resolveExecutable: () => "app-audio.exe",
    logger: { debug() {} },
  });
  const events: Array<[string, any]> = [];
  for (const name of ["started", "ended", "failed"]) {
    audio.on(name, (detail: any) => events.push([name, detail]));
  }
  return { audio, child, spawn, events };
}

describe("capturing one app's sound", () => {
  it("asks for the app by process id", () => {
    const { audio, spawn } = capture();
    audio.start({ pid: 42 });
    expect(spawn).toHaveBeenCalledWith("app-audio.exe", ["--pid=42"], { windowsHide: true });
  });

  it("says when Windows hands over everything on the output device instead", () => {
    const { audio, child, events } = capture();
    audio.on("whole-output", () => events.push(["whole-output", null]));
    audio.start({ pid: 42 });
    child.stderr.emit("data", '{"event":"started","pid":42}\n{"event":"whole-output"}\n');
    audio.stop();
    child.emit("close", 0);
    expect(events.map(([name]) => name)).toEqual(["started", "whole-output", "ended"]);
  });

  it("never splits a sample that the pipe cut in two", () => {
    const { audio, child } = capture();
    const pieces: Buffer[] = [];
    audio.on("data", (pcm: Buffer) => pieces.push(pcm));
    audio.start({ pid: 7 });

    child.stdout.emit("data", Buffer.from([1, 2, 3]));
    child.stdout.emit("data", Buffer.from([4]));
    child.stdout.emit("data", Buffer.from([5, 6, 7, 8]));

    expect(pieces.every((pcm) => pcm.length % 2 === 0)).toBe(true);
    expect([...Buffer.concat(pieces)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("tells an app that closed from one that broke, and says it once", () => {
    const closed = capture();
    closed.audio.start({ pid: 7 });
    closed.child.stderr.emit("data", '{"event":"started","pid":7}\n{"event":"en');
    closed.child.stderr.emit("data", 'ded","reason":"app-closed"}\n');
    closed.child.emit("close", 0);
    expect(closed.events).toEqual([
      ["started", { pid: 7 }],
      ["ended", { reason: "app-closed" }],
    ]);

    const broke = capture();
    broke.audio.start({ pid: 7 });
    broke.child.stderr.emit("data", '{"event":"error","step":"find","code":"not-running"}\n');
    broke.child.emit("close", 1);
    broke.child.emit("error", new Error("late"));
    expect(broke.events).toEqual([["failed", { step: "find", code: "not-running" }]]);
  });

  it("closes the helper's input to stop it, and ends one that stays", () => {
    vi.useFakeTimers();
    try {
      const { audio, child, events } = capture();
      audio.start({ pid: 7 });
      audio.stop();
      expect(child.stdin.end).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1000);
      expect(child.kill).toHaveBeenCalledTimes(1);
      child.emit("close", null);
      expect(events).toEqual([["ended", { reason: "stopped" }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a missing helper instead of throwing", async () => {
    const audio = new AppAudioCapture({ resolveExecutable: () => null, logger: { debug() {} } });
    const failed = new Promise((resolve) => audio.on("failed", resolve));
    audio.start({ pid: 7 });
    await expect(failed).resolves.toEqual({ step: "helper", code: "missing" });
  });
});
