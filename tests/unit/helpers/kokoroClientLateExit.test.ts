import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import os from "node:os";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * unloadEngine() kills the Kokoro child and forgets it at once, and the next
 * synthesis spawns a fresh one. The killed child's "exit" event arrives later.
 * It used to reject whatever was queued or running at that moment, which by
 * then belonged to the new child: a Read Aloud press right after an engine
 * reset, a model delete or a timed-out request failed with
 * "kokoro-host-exited" although the new engine was fine.
 */

class FakeChild extends EventEmitter {
  pid = 0;
  posted: Array<{ id: number; op: string }> = [];
  kill = vi.fn();
  postMessage(msg: { id: number; op: string }) {
    this.posted.push(msg);
  }
  reply(result: unknown) {
    const last = this.posted[this.posted.length - 1];
    this.emit("message", { id: last.id, ok: true, result });
  }
}

const children: FakeChild[] = [];

// `require("electron")` in src/helpers is CommonJS, which vi.mock cannot
// replace, so the stand-in goes into Node's own module cache instead.
const nodeRequire = createRequire(import.meta.url);
const ELECTRON_PATH = nodeRequire.resolve("electron");
const CLIENT_PATH = nodeRequire.resolve("../../../src/helpers/kokoroClient.js");
let realElectron: NodeJS.Module | undefined;
let KokoroClient: any;

beforeAll(() => {
  realElectron = nodeRequire.cache[ELECTRON_PATH];
  nodeRequire.cache[ELECTRON_PATH] = {
    id: ELECTRON_PATH,
    filename: ELECTRON_PATH,
    loaded: true,
    exports: {
      utilityProcess: {
        fork: () => {
          const child = new FakeChild();
          children.push(child);
          return child;
        },
      },
    },
  } as NodeJS.Module;
  delete nodeRequire.cache[CLIENT_PATH];
  KokoroClient = nodeRequire(CLIENT_PATH);
});

afterAll(() => {
  if (realElectron) nodeRequire.cache[ELECTRON_PATH] = realElectron;
  else delete nodeRequire.cache[ELECTRON_PATH];
  delete nodeRequire.cache[CLIENT_PATH];
});

beforeEach(() => {
  children.length = 0;
  vi.spyOn(os, "setPriority").mockImplementation(() => undefined);
});

describe("a Kokoro child that exits after it was replaced", () => {
  it("does not fail the new child's request", async () => {
    const client = new KokoroClient();
    client.synthesize("before the reset").catch(() => {});
    client.unloadEngine();

    const next = client.synthesize("after the reset");
    expect(children).toHaveLength(2);
    children[0].emit("exit", 1);

    children[1].reply("audio");
    await expect(next).resolves.toBe("audio");
  });

  it("leaves work queued behind the new child's request in place", async () => {
    const client = new KokoroClient();
    client.synthesize("before the reset").catch(() => {});
    client.unloadEngine();

    const first = client.synthesize("one");
    const second = client.synthesize("two");
    children[0].emit("exit", null);

    children[1].reply("a1");
    await expect(first).resolves.toBe("a1");
    children[1].reply("a2");
    await expect(second).resolves.toBe("a2");
    expect(client.getEngineStatus().error).toBeNull();
  });

  it("still fails the request in flight when the current child exits", async () => {
    const client = new KokoroClient();

    const pending = client.synthesize("one");
    children[0].emit("exit", 1);

    await expect(pending).rejects.toMatchObject({ code: "kokoro-host-exited" });
  });
});
