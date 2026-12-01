import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The History and Dashboard pages render whatever this store holds. The main
 * process tells it about new, deleted, cleared and reloaded transcripts over
 * IPC; these tests play those events and check the list the pages would show.
 */

type Item = { id: number; text: string };

function fakeApi(initial: Item[] = []) {
  const handlers: Record<string, (payload?: any) => void> = {};
  const capture = (name: string) =>
    vi.fn((handler: (payload?: any) => void) => {
      handlers[name] = handler;
      return vi.fn();
    });
  const api = {
    getTranscriptions: vi.fn().mockResolvedValue(initial),
    onTranscriptionAdded: capture("added"),
    onTranscriptionDeleted: capture("deleted"),
    onTranscriptionsCleared: capture("cleared"),
    onTranscriptionsReloaded: capture("reloaded"),
  };
  return { api, handlers };
}

async function loadStore(initial: Item[] = []) {
  const { api, handlers } = fakeApi(initial);
  window.electronAPI = api as any;
  const store = await import("../../../src/stores/transcriptionStore");
  return { store, api, handlers };
}

const ids = (items: Item[]) => items.map((item) => item.id);

beforeEach(() => {
  vi.resetModules();
  (window as any).addEventListener = vi.fn();
});

describe("transcription store", () => {
  it("binds the IPC listeners once, however often it is initialised", async () => {
    const { store, api } = await loadStore([{ id: 1, text: "a" }]);

    await store.initializeTranscriptions();
    await store.initializeTranscriptions(10);

    expect(api.onTranscriptionAdded).toHaveBeenCalledTimes(1);
    expect(api.getTranscriptions).toHaveBeenLastCalledWith(10);
    expect((window as any).addEventListener).toHaveBeenCalledWith(
      "beforeunload",
      expect.any(Function)
    );
  });

  it("puts a new transcript first, replacing an older copy with the same id", async () => {
    const { store, handlers } = await loadStore([
      { id: 1, text: "one" },
      { id: 2, text: "two" },
    ]);
    await store.initializeTranscriptions();

    handlers.added({ id: 3, text: "three" });
    handlers.added({ id: 1, text: "one, edited" });
    handlers.added(null);

    const snapshot = (await loadSnapshot(store)) as Item[];
    expect(ids(snapshot)).toEqual([1, 3, 2]);
    expect(snapshot[0].text).toBe("one, edited");
  });

  it("keeps no more than the limit it was loaded with", async () => {
    const { store } = await loadStore([]);
    await store.initializeTranscriptions(2);

    store.addTranscription({ id: 1, text: "a" } as any);
    store.addTranscription({ id: 2, text: "b" } as any);
    store.addTranscription({ id: 3, text: "c" } as any);

    expect(ids((await loadSnapshot(store)) as Item[])).toEqual([3, 2]);
  });

  it("removes a deleted transcript and ignores unknown or missing ids", async () => {
    const { store, handlers } = await loadStore([
      { id: 1, text: "a" },
      { id: 2, text: "b" },
    ]);
    await store.initializeTranscriptions();
    const before = await loadVersion(store);

    handlers.deleted({ id: 99 });
    store.removeTranscription(0);
    expect(await loadVersion(store)).toBe(before);

    handlers.deleted({ id: 1 });
    expect(ids((await loadSnapshot(store)) as Item[])).toEqual([2]);
    expect(await loadVersion(store)).toBe(before + 1);
  });

  it("empties on clear, and only announces a change when there was one", async () => {
    const { store, handlers } = await loadStore([{ id: 1, text: "a" }]);
    await store.initializeTranscriptions();

    handlers.cleared();
    expect(await loadSnapshot(store)).toEqual([]);
    const after = await loadVersion(store);
    handlers.cleared();
    expect(await loadVersion(store)).toBe(after);
  });

  it("takes a reloaded list as is, and an unusable one as empty", async () => {
    const { store, handlers } = await loadStore([{ id: 1, text: "a" }]);
    await store.initializeTranscriptions();

    handlers.reloaded([{ id: 5, text: "e" }]);
    expect(ids((await loadSnapshot(store)) as Item[])).toEqual([5]);

    handlers.reloaded({ success: true, data: [] });
    expect(await loadSnapshot(store)).toEqual([]);
  });

  it("tells subscribers about each change", async () => {
    const { store } = await loadStore([]);
    await store.initializeTranscriptions();
    const listener = vi.fn();
    const unsubscribe = subscribe(store, listener);

    store.addTranscription({ id: 1, text: "a" } as any);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.addTranscription({ id: 2, text: "b" } as any);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("works without the optional IPC events", async () => {
    window.electronAPI = { getTranscriptions: vi.fn().mockResolvedValue([]) } as any;
    const store = await import("../../../src/stores/transcriptionStore");
    await expect(store.initializeTranscriptions()).resolves.toEqual([]);
  });
});

/**
 * The store exposes its state only through React hooks. A minimal stand-in for
 * useSyncExternalStore reads the snapshot and subscribes the same way React
 * does, without rendering anything.
 */
let captured: { subscribe: (l: () => void) => () => void; getSnapshot: () => unknown } | null =
  null;

vi.mock("react", () => ({
  useSyncExternalStore: (subscribe: any, getSnapshot: any) => {
    captured = { subscribe, getSnapshot };
    return getSnapshot();
  },
}));

async function loadSnapshot(store: any) {
  return store.useTranscriptions();
}

async function loadVersion(store: any) {
  return store.useTranscriptionsVersion();
}

function subscribe(store: any, listener: () => void) {
  store.useTranscriptions();
  return captured!.subscribe(listener);
}
