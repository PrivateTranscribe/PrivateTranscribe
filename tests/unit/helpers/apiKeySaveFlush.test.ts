import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A quit waits for an API key that is not on disk yet, and for nothing else. */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createApiKeySaveFlush, FLUSH_LIMIT_MS } = require("../../../src/helpers/apiKeySaveFlush");

class FakePage extends EventEmitter {
  send = vi.fn();
  isDestroyed = () => false;
}

describe("flushing API keys before a quit", () => {
  let ipcMain: EventEmitter;
  let flush: () => Promise<void>;
  const report = (sender: FakePage, pending: boolean) =>
    ipcMain.emit("api-key-saves-pending", { sender }, pending);
  const isDone = async (promise: Promise<void>) => {
    let done = false;
    void promise.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    return done;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    ipcMain = new EventEmitter();
    flush = createApiKeySaveFlush({ ipcMain });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for nothing when every key is saved", async () => {
    const page = new FakePage();
    report(page, true);
    report(page, false);
    expect(await isDone(flush())).toBe(true);
    expect(page.send).not.toHaveBeenCalled();
  });

  it("asks each window with a waiting key, and waits for all of them", async () => {
    const [panel, overlay] = [new FakePage(), new FakePage()];
    report(panel, true);
    report(overlay, true);
    const flushed = flush();
    expect(panel.send).toHaveBeenCalledWith("flush-api-key-saves");
    expect(overlay.send).toHaveBeenCalledWith("flush-api-key-saves");

    report(panel, false);
    expect(await isDone(flushed)).toBe(false);
    report(overlay, false);
    expect(await isDone(flushed)).toBe(true);
  });

  it("stops waiting at the limit, as with GNOME's keyring window open", async () => {
    report(new FakePage(), true);
    const flushed = flush();
    await vi.advanceTimersByTimeAsync(FLUSH_LIMIT_MS - 1);
    expect(await isDone(flushed)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await isDone(flushed)).toBe(true);
  });

  it.each(["destroyed", "render-process-gone", "did-navigate"])(
    "does not wait for a page that is gone (%s)",
    async (event) => {
      const page = new FakePage();
      report(page, true);
      const flushed = flush();
      page.emit(event);
      expect(await isDone(flushed)).toBe(true);
    }
  );
});
