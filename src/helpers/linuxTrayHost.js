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

// A login item can start before the desktop's tray host does: GNOME's comes up
// 450 to 800 ms after its login items start (measured on Ubuntu 24.04, GNOME 46, #184).
// A login launch waits this long for one before it gives up on the tray.
const LOGIN_TRAY_HOST_WAIT_MS = 5000;
const TRAY_HOST_POLL_MS = 250;

async function waitForLinuxTrayHost({
  timeoutMs = LOGIN_TRAY_HOST_WAIT_MS,
  intervalMs = TRAY_HOST_POLL_MS,
  check = hasLinuxTrayHost,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    if (check()) return true;
    if (now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

module.exports = { hasLinuxTrayHost, waitForLinuxTrayHost, WATCHER_NAME, LOGIN_TRAY_HOST_WAIT_MS };
