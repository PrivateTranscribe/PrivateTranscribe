// The "Text copied" toast's description after an automatic paste fell back to
// the clipboard. `reason` is the paste's fallbackReason, if it gave one.
//
// On GNOME Wayland and on X11 the text is in both selections, so Shift+Insert
// pastes it everywhere, terminals included; in GNOME's terminal Ctrl+V is
// bash's quoted-insert, and on X11 a terminal ignores it.

const SELECTION_KEYS =
  "Click your text field and press Shift+Insert, or Ctrl+Shift+V in a terminal.";
const ALLOW_HINT = "To paste for you, allow it under Settings, Microphone & Permissions.";

/**
 * @param {object} options
 * @param {string|null} options.reason the paste's fallbackReason
 * @param {boolean} options.gnomeSession no reason, but the session pastes through GNOME
 * @param {string} options.platform process.platform of the app
 */
export function pasteFallbackDescription({ reason, gnomeSession = false, platform = "win32" }) {
  if (gnomeSession) return `Automatic paste was unavailable. ${SELECTION_KEYS}`;
  switch (reason) {
    case "gnome-permission":
      return `${SELECTION_KEYS} ${ALLOW_HINT}`;
    case "gnome-declined":
      return `Pasting was cancelled in GNOME's Remote Desktop window. ${SELECTION_KEYS} ${ALLOW_HINT}`;
    case "gnome-unavailable":
      return `GNOME's remote control isn't available, so nothing was pasted. ${SELECTION_KEYS}`;
    case "gnome-late":
      return `GNOME was too slow, so nothing was pressed. ${SELECTION_KEYS}`;
    case "gnome-failed":
      return `GNOME didn't send the paste. ${SELECTION_KEYS}`;
    case "xdotool-failed":
      return `xdotool didn't send the paste. ${SELECTION_KEYS}`;
    default: {
      const pasteKey = platform === "darwin" ? "Cmd+V" : "Ctrl+V";
      return `Automatic paste was unavailable. Click your text field and press ${pasteKey}.`;
    }
  }
}
