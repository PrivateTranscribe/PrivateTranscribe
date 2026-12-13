// Whether a Linux desktop can show a tray icon right now.
//
// Electron draws a Linux tray icon through StatusNotifierItem, which needs a
// host on the session bus (GNOME's AppIndicator extension, KDE, waybar...).
// With no host, `new Tray()` still succeeds and the icon simply never appears,
// so the app has to ask the bus itself before it hides a window "to the tray".
const { spawnSync } = require("child_process");

const WATCHER_NAME = "org.kde.StatusNotifierWatcher";
const DBUS_TIMEOUT_MS = 1000;

function hasLinuxTrayHost({ run = spawnSync } = {}) {
  try {
    const result = run(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        "--dest=org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus.NameHasOwner",
        `string:${WATCHER_NAME}`,
      ],
      { encoding: "utf8", timeout: DBUS_TIMEOUT_MS }
    );
    if (!result || result.error || result.status !== 0) return false;
    return /boolean\s+true/.test(String(result.stdout || ""));
  } catch {
    // No dbus-send, or no session bus: nothing can show the icon either.
    return false;
  }
}

module.exports = { hasLinuxTrayHost, WATCHER_NAME };
