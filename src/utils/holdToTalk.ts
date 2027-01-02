import type { GnomeHoldState } from "../types/electron";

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

/** Hold can work here, and GNOME has neither allowed the key nor turned it down yet. */
export function isWaitingForGnomeHold(
  state: GnomeHoldState | null | undefined,
  activationMode: string
): boolean {
  if (!state?.available || state.active || activationMode === "tap") return false;
  return !state.declined && !state.deferred && !state.failed;
}

type ActivationMode = "tap" | "push" | "tapHold";

interface SetupKey {
  activationMode: ActivationMode;
  /** The key reaches the app only as a press, so it can only tap. */
  tapOnly: boolean;
  gnomeHold: GnomeHoldState | null;
}

/**
 * What the dictation key does right now. On GNOME Wayland a chosen hold mode
 * works as Tap until GNOME has allowed it, so someone told to let go of the key
 * would leave the microphone recording.
 */
export function workingActivationMode({
  activationMode,
  tapOnly,
  gnomeHold,
}: SetupKey): ActivationMode {
  const holdNotAllowed = Boolean(gnomeHold?.available && !gnomeHold.active);
  return tapOnly || holdNotAllowed ? "tap" : activationMode;
}

/** The line under setup's "You're all set!", in the words around the key. */
export function setupDoneHint(key: SetupKey): { before: string; after: string } {
  const mode = workingActivationMode(key);
  if (mode === "push") {
    return { before: "Hold", after: "while speaking, then release to transcribe." };
  }
  if (mode === "tapHold") {
    return { before: "Press", after: "to start dictating, or hold it while speaking." };
  }
  if (key.activationMode === "tap" || key.tapOnly) {
    return { before: "Press", after: "to start dictating into any app." };
  }
  const refused = key.gnomeHold?.declined || key.gnomeHold?.failed;
  return {
    before: "Press",
    after: refused
      ? "once to start and again to stop."
      : "once to start and again to stop. Once you choose Add in GNOME's window, you can hold it.",
  };
}
