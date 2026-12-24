import path from "node:path";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const requireHelper = createRequire(path.resolve("src/helpers/clipboard.js"));

/**
 * The text is on the clipboard before the paste helper starts, so nothing is
 * left to wait for. A timer here costs about 15 ms on Windows even at 0 ms,
 * because that is how coarse its clock is (#150). The helper itself keeps
 * Ctrl+V 30 ms away from the clipboard write.
 */
describe("starting the Windows paste helper", () => {
  it("starts it in the same tick, and still passes what is left of the 30 ms floor", async () => {
    const ClipboardManager = requireHelper("./clipboard.js");
    const manager = new ClipboardManager();
    manager.safeLog = () => {};
    manager.pasteDiagnostics.record = vi.fn();
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    manager._spawnFastPaste = vi.fn(() => child);

    const marks = { written: performance.now() };
    const pending = manager.pasteWithFastPaste("fake-helper.exe", null, { marks, text: "text" });
    const startedAtOnce = manager._spawnFastPaste.mock.calls.length;

    await vi.waitFor(() => expect(manager._spawnFastPaste).toHaveBeenCalledTimes(1));
    child.emit("close", 9);
    await expect(pending).rejects.toThrow("exited with code 9");

    expect(startedAtOnce).toBe(1);
    const args: string[] = manager._spawnFastPaste.mock.calls[0][1];
    const floorLeft = Number(args[args.indexOf("--min-delay-ms") + 1]);
    expect(floorLeft).toBeGreaterThan(0);
    expect(floorLeft).toBeLessThanOrEqual(30);
  });
});
