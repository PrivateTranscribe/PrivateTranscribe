import defaultPlaybackHotkeys from "./readAloudPlaybackHotkeys.json";
import linuxPlaybackHotkeys from "./readAloudPlaybackHotkeysLinux.json";

/**
 * Read Aloud's playback keys before the user picks their own. GNOME switches
 * workspaces with Ctrl+Alt+Left and Right, so Linux uses Ctrl+Alt+Comma and
 * Period, which no GNOME schema on Ubuntu 26.04 binds. The main process picks
 * the same way in src/helpers/readAloudPlaybackKeys.js.
 */
export function defaultReadAloudPlaybackHotkeys(
  platform = typeof window !== "undefined" ? window.electronAPI?.getPlatform?.() : undefined
): Record<"toggle" | "back" | "forward", string> {
  return platform === "linux" ? linuxPlaybackHotkeys : defaultPlaybackHotkeys;
}
