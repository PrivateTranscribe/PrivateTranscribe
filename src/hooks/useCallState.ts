import { useEffect, useState } from "react";
import type { CallState } from "../types/electron";

/** What the call recorder is doing, kept up to date. Null until it is known. */
export function useCallState(): CallState | null {
  const [state, setState] = useState<CallState | null>(null);

  useEffect(() => {
    let current = true;
    let told = false;
    const stop = window.electronAPI?.onCallState?.((next) => {
      told = true;
      setState(next);
    });
    void window.electronAPI?.callGetState?.().then((first) => {
      // An update that came in meanwhile is the newer one.
      if (current && !told) setState(first);
    });
    return () => {
      current = false;
      stop?.();
    };
  }, []);

  return state;
}
