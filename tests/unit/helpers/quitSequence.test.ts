import { describe, expect, it, vi } from "vitest";

const { createBeforeQuitHandler } = require("../../../src/helpers/quitSequence");

type Step = [string, () => unknown];

/**
 * A stand-in for the app around the quit handler: the quit it sends, the
 * teardown it runs and the log it writes to, with every call recorded.
 */
function setup(
  overrides: {
    steps?: Step[];
    stops?: Step[];
    isInstalling?: () => boolean;
    quit?: () => void;
    logDebug?: (message: string) => void;
  } = {}
) {
  const ran: string[] = [];
  const quit = vi.fn(overrides.quit);
  const logError = vi.fn();
  const logDebug = vi.fn(overrides.logDebug);
  const step = (name: string): Step => [name, () => void ran.push(name)];
  const stop = (name: string): Step => [name, async () => void ran.push(name)];

  const handler = createBeforeQuitHandler({
    quit,
    isInstalling: overrides.isInstalling ?? (() => false),
    steps: overrides.steps ?? [step("tray"), step("hotkeys")],
    stops: overrides.stops ?? [stop("whisper-server"), stop("llama-server")],
    logError,
    logDebug,
  });

  return { handler, quit, logError, logDebug, ran, step, stop };
}

const quitEvent = () => ({ preventDefault: vi.fn() });

const boom = (name: string): Step => [
  name,
  () => {
    throw new Error(`${name} blew up`);
  },
];

describe("the quit sequence", () => {
  it("holds the first quit until the servers have stopped, then quits", async () => {
    let finishStop = () => {};
    const slowStop: Step = ["whisper-server", () => new Promise<void>((r) => (finishStop = r))];
    const { handler, quit, ran } = setup({ stops: [slowStop] });
    const event = quitEvent();

    const done = handler(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(ran).toEqual(["tray", "hotkeys"]);
    // A whole turn of the event loop, so a quit that did not wait would show.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(quit).not.toHaveBeenCalled();

    finishStop();
    await done;
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("lets the quit it sends itself straight through", async () => {
    const { handler, quit, ran } = setup();
    await handler(quitEvent());
    ran.length = 0;

    const second = quitEvent();
    expect(handler(second)).toBeUndefined();

    expect(second.preventDefault).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  // Issue #177: the handler had already cancelled the quit when a require
  // inside it threw, so the second quit never went out and the app stayed open.
  it("still quits when a teardown step throws", async () => {
    const { handler, quit, logError, ran } = setup({ steps: [boom("hotkeys")] });

    await handler(quitEvent());

    expect(ran).toEqual(["whisper-server", "llama-server"]);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0][0]).toContain("hotkeys");
    expect(logError.mock.calls[0][1]).toMatchObject({ message: "hotkeys blew up" });
  });

  it("runs the step after the one that threw", async () => {
    const ran: string[] = [];
    const { handler } = setup({
      steps: [boom("tray"), ["hotkeys", () => void ran.push("hotkeys")]],
    });

    await handler(quitEvent());

    expect(ran).toEqual(["hotkeys"]);
  });

  it("still quits when a server stop throws before it returns a promise", async () => {
    const ran: string[] = [];
    const { handler, quit, logError } = setup({
      stops: [boom("whisper-server"), ["llama-server", async () => void ran.push("llama-server")]],
    });

    await handler(quitEvent());

    expect(ran).toEqual(["llama-server"]);
    expect(quit).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0][0]).toContain("whisper-server");
  });

  it("still quits when a server stop rejects", async () => {
    const { handler, quit, logError } = setup({
      stops: [["Parakeet host", () => Promise.reject(new Error("host gone"))]],
    });

    await handler(quitEvent());

    expect(quit).toHaveBeenCalledTimes(1);
    expect(logError.mock.calls[0][0]).toContain("Parakeet host");
  });

  it("still quits when the log itself throws", async () => {
    const { handler, quit, logError } = setup({ steps: [boom("tray")] });
    logError.mockImplementation(() => {
      throw new Error("log closed");
    });

    await handler(quitEvent());

    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("stands aside while an update is installing", async () => {
    const { handler, quit, ran } = setup({ isInstalling: () => true });
    const event = quitEvent();

    await handler(event);

    // The installer is waiting for this exit, so the quit is not cancelled and
    // no second one is sent. The teardown still runs.
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(ran).toEqual(["tray", "hotkeys", "whisper-server", "llama-server"]);
  });

  it("still cancels and quits when the update check throws", async () => {
    const { handler, quit } = setup({
      isInstalling: () => {
        throw new Error("updater gone");
      },
    });
    const event = quitEvent();

    await handler(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("reports a quit that throws instead of rejecting", async () => {
    const { handler, logError } = setup({
      quit: () => {
        throw new Error("app gone");
      },
    });

    await expect(handler(quitEvent())).resolves.toBeUndefined();

    expect(logError.mock.calls[0][0]).toContain("second quit");
  });

  it("runs without an event object", async () => {
    const { handler, quit, logError } = setup();

    await handler();

    expect(quit).toHaveBeenCalledTimes(1);
    expect(logError).not.toHaveBeenCalled();
  });

  // Electron stores the first before-quit's answer after its listeners return.
  // A second quit sent from inside that emit would have its flag overwritten.
  it("sends the second quit from a new turn of the event loop", async () => {
    const { handler, quit } = setup();

    const done = handler(quitEvent());
    for (let i = 0; i < 50; i += 1) await Promise.resolve();

    expect(quit).not.toHaveBeenCalled();
    await done;
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("marks each stage in the debug log", async () => {
    const { handler, logDebug } = setup();

    await handler(quitEvent());
    handler(quitEvent());

    expect(logDebug.mock.calls.map(([message]) => message)).toEqual([
      "Quit: first before-quit, cancelled",
      "Quit: engines stopped, sending the second quit",
      "Quit: second before-quit, let through",
    ]);
  });

  it("still quits when the debug log throws", async () => {
    const { handler, quit } = setup({
      logDebug: () => {
        throw new Error("log file gone");
      },
    });

    await handler(quitEvent());

    expect(quit).toHaveBeenCalledTimes(1);
  });
});
