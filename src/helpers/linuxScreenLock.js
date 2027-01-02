const SCREENSAVER = "org.gnome.ScreenSaver";
const SCREENSAVER_PATH = "/org/gnome/ScreenSaver";

/**
 * Tells the app when GNOME locks and unlocks the screen.
 *
 * Electron sends no lock-screen or unlock-screen event on Linux, so without
 * this a hands-free dictation ran on behind the lock screen, and the next tap
 * pasted everything the microphone had heard. GNOME sends the same signal on
 * Wayland and X11, whichever way the dictation key is bound.
 *
 * GNOME also sends it when it blanks an idle screen, before or without a lock.
 *
 * @returns {Promise<boolean>} whether the app will hear of a lock.
 */
async function watchLinuxScreenLock({
  onLock,
  onUnlock,
  platform = process.platform,
  loadDbus = () => require("@homebridge/dbus-native"),
  logger,
}) {
  if (platform !== "linux") return false;
  try {
    const bus = loadDbus().sessionBus();
    bus.connection.on("error", (error) => {
      logger?.debug("[ScreenLock] D-Bus connection error", { error: error?.message });
    });
    bus.signals.on(bus.mangle(SCREENSAVER_PATH, SCREENSAVER, "ActiveChanged"), ([active]) => {
      if (active) onLock();
      else onUnlock();
    });
    await new Promise((resolve, reject) => {
      bus.addMatch(
        `type='signal',sender='${SCREENSAVER}',interface='${SCREENSAVER}',member='ActiveChanged'`,
        (error) => (error ? reject(new Error(String(error.message ?? error))) : resolve())
      );
    });
    return true;
  } catch (error) {
    logger?.warn("[ScreenLock] The app will not hear of a screen lock", { error: error?.message });
    return false;
  }
}

module.exports = { watchLinuxScreenLock };
