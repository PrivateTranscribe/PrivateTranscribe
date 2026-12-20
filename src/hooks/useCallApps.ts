import { useEffect, useState } from "react";
import type { CallApp } from "../types/electron";

const EVERY_MS = 3000;

/**
 * The apps a call can be written down from, null until the first answer. Kept up
 * to date while the user looks at the window: joining a call and coming back
 * here is enough to see it.
 */
export function useCallApps(): CallApp[] | null {
  const [apps, setApps] = useState<CallApp[] | null>(null);

  useEffect(() => {
    let current = true;
    const load = async () => {
      const found = (await window.electronAPI?.callListApps?.()) ?? [];
      if (current) setApps(found);
    };
    const onFocus = () => void load();
    void load();
    const timer = setInterval(() => {
      if (document.hasFocus()) void load();
    }, EVERY_MS);
    window.addEventListener("focus", onFocus);
    return () => {
      current = false;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  return apps;
}
