import { useSyncExternalStore } from "react";

/**
 * A level that changes every display frame, held outside React state.
 *
 * The mic meter writes about 60 to 165 times a second. Kept as state at the
 * top of the overlay, every write re-rendered the whole overlay, and each of
 * those renders read the button's layout for the menu position. Held here,
 * only the components that draw the level subscribe, so a frame re-renders
 * the five bars, the halo and the ring and nothing else.
 */
export function createLevelSignal(initial = 0) {
  let value = initial;
  const listeners = new Set();
  return {
    get: () => value,
    set(next) {
      if (next === value) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The signal's current value, re-rendering only the calling component. */
export function useLevelSignal(signal) {
  return useSyncExternalStore(signal.subscribe, signal.get, signal.get);
}
