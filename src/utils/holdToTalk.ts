/**
 * Hold and Both need a listener that sees the dictation key go up. Windows has
 * one. On Linux, Electron's global shortcuts report presses only, so the app
 * offers Tap there and treats a saved Hold or Both as Tap (#194). GNOME on
 * Wayland is the exception where its shortcuts portal can bind the key (#195):
 * main reports that through getHotkeyModeInfo, and the page passes it on here.
 */
let gnomeHoldAvailable = false;

export function setGnomeHoldAvailable(available: boolean): void {
  gnomeHoldAvailable = available;
}

export function canHoldToTalk(): boolean {
  if (typeof window === "undefined") return true;
  return window.electronAPI?.getPlatform?.() !== "linux" || gnomeHoldAvailable;
}
