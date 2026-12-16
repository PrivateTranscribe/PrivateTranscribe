import { useSyncExternalStore } from "react";

/**
 * Which API keys this window could not write to disk on their latest save.
 *
 * Several components each hold their own useSettings, so the result lives here,
 * once per window: the card that shows "API key saved" reads it no matter which
 * component made the save.
 *
 * A key is saved once typing has settled: on blur, on Enter, or after a pause.
 * The first save can make GNOME ask for a keyring password, and a save on the
 * first keystroke put that window in the middle of the key, so the rest of it
 * went into GNOME's password field (#216).
 */

export type ApiKeyId =
  "openai" | "anthropic" | "gemini" | "groq" | "customTranscription" | "customReasoning";

const unsaved = new Set<ApiKeyId>();
const latestRun = new Map<ApiKeyId, number>();
const listeners = new Set<() => void>();
let snapshot: ReadonlySet<ApiKeyId> = new Set();

function publish() {
  snapshot = new Set(unsaved);
  for (const listener of listeners) listener();
}

/** Start a save of this key. Returns a token that only the latest save holds. */
export function beginApiKeySave(id: ApiKeyId): number {
  const run = (latestRun.get(id) ?? 0) + 1;
  latestRun.set(id, run);
  return run;
}

/**
 * Record how a save ended. A result from a save that a later one replaced is
 * ignored. Returns whether this was the latest save.
 */
export function finishApiKeySave(id: ApiKeyId, run: number, saved: boolean): boolean {
  if (latestRun.get(id) !== run) return false;
  if (saved === !unsaved.has(id)) return true;
  if (saved) unsaved.delete(id);
  else unsaved.add(id);
  publish();
  return true;
}

/** Whether this key's latest save did not reach the disk. */
export function isApiKeyUnsaved(id: ApiKeyId): boolean {
  return snapshot.has(id);
}

/** Call `listener` whenever a key turns saved or unsaved. Returns the unsubscribe. */
export function subscribeApiKeySaves(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The keys whose latest save did not reach the disk. */
export function useUnsavedApiKeys(): ReadonlySet<ApiKeyId> {
  return useSyncExternalStore(subscribeApiKeySaves, () => snapshot);
}

/** How long typing must pause before a key is saved on its own. */
export const API_KEY_SAVE_PAUSE_MS = 1500;

/** "typing": changed and not yet saved. "saving": the save is running. */
export type ApiKeyActivity = "typing" | "saving";

const waiting = new Map<ApiKeyId, { timer: ReturnType<typeof setTimeout>; save: () => void }>();
const activity = new Map<ApiKeyId, ApiKeyActivity>();
const activityListeners = new Set<() => void>();
let flushesOnClose = false;
let saving = 0;
let reportedPending = false;

function setActivity(id: ApiKeyId, next: ApiKeyActivity | null) {
  if ((activity.get(id) ?? null) === next) return;
  if (next) activity.set(id, next);
  else activity.delete(id);
  for (const listener of activityListeners) listener();
}

/** A quit waits for the keys this window has not saved yet. */
function reportPending() {
  const pending = waiting.size > 0 || saving > 0;
  if (pending === reportedPending || typeof window === "undefined") return;
  reportedPending = pending;
  window.electronAPI?.setApiKeySavesPending?.(pending);
}

/**
 * Save this key once typing settles. Each call replaces the one before it, so
 * only the latest value is written. `save` resolves true when the key reached
 * the disk; `onResult` hears of the latest save only.
 */
export function scheduleApiKeySave(
  id: ApiKeyId,
  save: () => Promise<boolean>,
  onResult: (saved: boolean) => void
) {
  const run = beginApiKeySave(id);
  const finish = (saved: boolean) => {
    saving -= 1;
    reportPending();
    if (!finishApiKeySave(id, run, saved)) return;
    setActivity(id, null);
    onResult(saved);
  };
  const start = () => {
    waiting.delete(id);
    saving += 1;
    setActivity(id, "saving");
    save().then(finish, () => finish(false));
  };

  const earlier = waiting.get(id);
  if (earlier) clearTimeout(earlier.timer);
  waiting.set(id, { timer: setTimeout(start, API_KEY_SAVE_PAUSE_MS), save: start });
  setActivity(id, "typing");
  reportPending();

  if (!flushesOnClose && typeof window !== "undefined") {
    flushesOnClose = true;
    window.addEventListener?.("pagehide", flushApiKeySaves);
    window.electronAPI?.onFlushApiKeySaves?.(flushApiKeySaves);
  }
}

/** Start every save that is still waiting for typing to settle. */
export function flushApiKeySaves() {
  for (const { timer, save } of [...waiting.values()]) {
    clearTimeout(timer);
    save();
  }
}

/** What is happening to this key right now, or null when it is at rest. */
export function getApiKeyActivity(id: ApiKeyId): ApiKeyActivity | null {
  return activity.get(id) ?? null;
}

export function subscribeApiKeyActivity(listener: () => void): () => void {
  activityListeners.add(listener);
  return () => {
    activityListeners.delete(listener);
  };
}

export function useApiKeyActivity(id: ApiKeyId | undefined): ApiKeyActivity | null {
  return useSyncExternalStore(subscribeApiKeyActivity, () => (id ? getApiKeyActivity(id) : null));
}
