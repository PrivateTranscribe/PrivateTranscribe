import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The idle shutdown minutes reach the main process from a window
 * (`*-set-idle-timeout-minutes`, `sync-startup-preferences`) and from the
 * settings file at start, with no upper bound. A settings import takes any
 * number for the local AI server's value.
 *
 * Node runs a timer whose delay is over 2^31 - 1 ms (about 24.8 days) after
 * 1 ms instead. Each idle check found the engine not idle yet and scheduled
 * the next one with the same oversized delay, so a timeout of more than about
 * 35,800 minutes woke the main process every millisecond for as long as the
 * engine stayed loaded.
 *
 * Real timers on purpose: the fake clock does not reproduce Node's overflow.
 */

const WhisperServerManager = require("../../../src/helpers/whisperServer");
const LlamaServerManager = require("../../../src/helpers/llamaServer");
const ParakeetClient = require("../../../src/helpers/parakeetClient");

// 100,000 minutes is about 69 days.
const HUGE_MINUTES = 100_000;
const HUGE_MS = HUGE_MINUTES * 60 * 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.restoreAllMocks();
});

/** How often the idle check ran in 60 ms of real time. */
async function checksIn60Ms(manager: any) {
  const check = vi.spyOn(manager, "checkIdleAndStop");
  manager._scheduleIdleCheck();
  await sleep(60);
  return check.mock.calls.length;
}

describe("idle shutdown with a timeout longer than a Node timer can wait", () => {
  // Node prints a TimeoutOverflowWarning for each oversized timer.
  const quietWarnings = () => {
    const onWarning = () => {};
    process.on("warning", onWarning);
    return () => process.off("warning", onWarning);
  };

  it("whisper-server waits instead of checking every millisecond", async () => {
    const restoreWarnings = quietWarnings();
    const manager = new WhisperServerManager();
    manager.process = {};
    manager.ready = true;
    manager.lastUsedTime = Date.now();
    manager.idleTimeoutMs = HUGE_MS;
    cleanup = () => {
      manager._clearIdleCheck();
      restoreWarnings();
    };

    expect(await checksIn60Ms(manager)).toBe(0);
  });

  it("llama-server waits instead of checking every millisecond", async () => {
    const restoreWarnings = quietWarnings();
    const manager = new LlamaServerManager();
    manager.process = {};
    manager.ready = true;
    manager.lastUsedTime = Date.now();
    manager.idleTimeoutMs = HUGE_MS;
    cleanup = () => {
      clearTimeout(manager.idleCheckTimeout);
      restoreWarnings();
    };

    expect(await checksIn60Ms(manager)).toBe(0);
  });

  it("the Parakeet engine waits instead of checking every millisecond", async () => {
    const restoreWarnings = quietWarnings();
    const client = new ParakeetClient({ getModelDir: () => "unused" });
    client.loaded = true;
    client.lastUsedTime = Date.now();
    client.idleTimeoutMs = HUGE_MS;
    cleanup = () => {
      client._clearIdleTimer();
      restoreWarnings();
    };

    expect(await checksIn60Ms(client)).toBe(0);
  });
});
