/**
 * Hold and Both need a listener that sees the dictation key go up. Windows has
 * one. Linux has none yet: Electron's global shortcuts report presses only, so
 * the app offers Tap there and treats a saved Hold or Both as Tap (#194).
 */
export function canHoldToTalk(): boolean {
  return typeof window === "undefined" || window.electronAPI?.getPlatform?.() !== "linux";
}
