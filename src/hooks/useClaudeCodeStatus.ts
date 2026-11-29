import { useCallback, useEffect, useState } from "react";

/** Claude Code's own install page: native installer, WinGet and npm for Windows. */
export const CLAUDE_CODE_SETUP_URL = "https://code.claude.com/docs/en/setup";

/**
 * What a user without Claude Code reads. The app runs the `claude` command-line
 * tool, which the Claude desktop app does not put on the PC by itself.
 */
export const CLAUDE_CODE_NOT_FOUND_HELP =
  "Claude Code was not found on this PC. The Claude desktop app alone is not enough: install Claude Code, run claude once in a terminal to sign in, then check again.";

export function useClaudeCodeStatus() {
  const [status, setStatus] = useState<{ available: boolean; reason?: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    let active = true;
    const check = async () => {
      try {
        const result = await window.electronAPI?.agentModeRewriteStatus?.(revision > 0);
        if (active) setStatus(result || { available: false, reason: "unavailable" });
      } catch {
        if (active) setStatus({ available: false, reason: "unavailable" });
      }
    };
    void check();
    window.addEventListener("focus", check);
    return () => {
      active = false;
      window.removeEventListener("focus", check);
    };
  }, [revision]);
  return { status, refresh };
}
