import { useEffect, useState } from "react";
import type { CallDetail } from "../types/electron";
import { insertLine } from "../utils/callTranscripts";

/**
 * One call with its lines, kept up to date while it is being written.
 * `undefined` until it has loaded, null when there is no such call (any more).
 */
export function useCallDetail(id: number): CallDetail | null | undefined {
  const [detail, setDetail] = useState<CallDetail | null | undefined>(undefined);

  useEffect(() => {
    let current = true;
    const load = async () => {
      const loaded = (await window.electronAPI?.callGet?.(id)) ?? null;
      if (current) setDetail(loaded);
    };
    const stopLines = window.electronAPI?.onCallLine?.((line) => {
      if (line.callId !== id) return;
      setDetail((before) => before && { ...before, lines: insertLine(before.lines, line) });
    });
    const stopChanges = window.electronAPI?.onCallsChanged?.(() => void load());
    void load();
    return () => {
      current = false;
      stopLines?.();
      stopChanges?.();
    };
  }, [id]);

  return detail;
}
