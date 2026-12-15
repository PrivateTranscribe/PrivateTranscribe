/**
 * Which API keys read as saved on the AI Enhancement card.
 * @module tests/unit/utils/apiKeySaveState
 *
 * Saves can finish out of order, so only the latest save of a key decides
 * whether it reads as saved. A save waits until typing has settled (#216).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

async function freshStore() {
  vi.resetModules();
  return import("../../../src/utils/apiKeySaveState");
}

describe("apiKeySaveState", () => {
  let store: Awaited<ReturnType<typeof freshStore>>;

  beforeEach(async () => {
    store = await freshStore();
  });

  it("marks a key not saved when its latest save fails, and saved once one succeeds", () => {
    const failed = store.beginApiKeySave("openai");
    expect(store.finishApiKeySave("openai", failed, false)).toBe(true);
    expect(store.isApiKeyUnsaved("openai")).toBe(true);

    const saved = store.beginApiKeySave("openai");
    expect(store.finishApiKeySave("openai", saved, true)).toBe(true);
    expect(store.isApiKeyUnsaved("openai")).toBe(false);
  });

  it("ignores a failure that arrives after a later save succeeded", () => {
    const first = store.beginApiKeySave("groq");
    const second = store.beginApiKeySave("groq");
    store.finishApiKeySave("groq", second, true);

    expect(store.finishApiKeySave("groq", first, false)).toBe(false);
    expect(store.isApiKeyUnsaved("groq")).toBe(false);
  });

  it("keeps each key's state apart", () => {
    store.finishApiKeySave("openai", store.beginApiKeySave("openai"), false);

    expect(store.isApiKeyUnsaved("openai")).toBe(true);
    expect(store.isApiKeyUnsaved("anthropic")).toBe(false);
  });

  it("tells subscribers only when a key's state changes", () => {
    const listener = vi.fn();
    const unsubscribe = store.subscribeApiKeySaves(listener);

    store.finishApiKeySave("gemini", store.beginApiKeySave("gemini"), true);
    expect(listener).not.toHaveBeenCalled();
    store.finishApiKeySave("gemini", store.beginApiKeySave("gemini"), false);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
    store.finishApiKeySave("gemini", store.beginApiKeySave("gemini"), true);
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("saving a key once typing has settled", () => {
  let store: Awaited<ReturnType<typeof freshStore>>;
  const written: string[] = [];
  const results: boolean[] = [];
  let answer: (saved: boolean) => void = () => {};

  const type = (text: string, msPerKey = 100) => {
    for (let end = 1; end <= text.length; end++) {
      store.scheduleApiKeySave(
        "openai",
        () => {
          written.push(text.slice(0, end));
          return new Promise((resolve) => (answer = resolve));
        },
        (saved) => results.push(saved)
      );
      vi.advanceTimersByTime(msPerKey);
    }
  };

  beforeEach(async () => {
    store = await freshStore();
    vi.useFakeTimers();
    written.length = 0;
    results.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const KEY = "sk-test-only-" + "k".repeat(37);

  it("writes nothing while a 50-character key is typed, then the whole key once", () => {
    type(KEY);
    expect(written).toEqual([]);
    expect(store.getApiKeyActivity("openai")).toBe("typing");

    vi.advanceTimersByTime(store.API_KEY_SAVE_PAUSE_MS);
    expect(written).toEqual([KEY]);
    expect(store.getApiKeyActivity("openai")).toBe("saving");
  });

  it("writes at once on blur or Enter, and not again after the pause", () => {
    type(KEY);
    store.flushApiKeySaves();
    expect(written).toEqual([KEY]);
    vi.advanceTimersByTime(store.API_KEY_SAVE_PAUSE_MS * 2);
    expect(written).toEqual([KEY]);
  });

  it("reads as saving until the keyring answers", async () => {
    type("k");
    store.flushApiKeySaves();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(store.getApiKeyActivity("openai")).toBe("saving");
    expect(results).toEqual([]);

    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getApiKeyActivity("openai")).toBeNull();
    expect(results).toEqual([true]);
  });

  it("lands a key finished while the keyring's window was open", async () => {
    type("sk-ha");
    store.flushApiKeySaves();
    const keyringAnswers = answer;
    type("sk-half-and-the-rest");

    keyringAnswers(true);
    await vi.advanceTimersByTimeAsync(0);
    // The first save's answer is not the key's: the rest is still to be saved.
    expect(results).toEqual([]);
    expect(store.getApiKeyActivity("openai")).toBe("typing");

    await vi.advanceTimersByTimeAsync(store.API_KEY_SAVE_PAUSE_MS);
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(written).toEqual(["sk-ha", "sk-half-and-the-rest"]);
    expect(results).toEqual([true]);
  });

  it("reports a save that fails", async () => {
    type("k");
    store.flushApiKeySaves();
    answer(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toEqual([false]);
    expect(store.isApiKeyUnsaved("openai")).toBe(true);
  });
});
