/**
 * Start and stop of "mute my call while I dictate", behind the
 * voice-mute-start and voice-mute-stop IPC channels.
 *
 * The mic watcher starts only once this feature is used, so the first
 * dictation after turning it on waits briefly for the watcher's first look.
 * A stop that lands during that wait, or while the key is going down, wins:
 * holding the key after it would leave the call muted after the dictation
 * ended. After the wait, a watcher that has still not looked reads as no call,
 * as before, so only a call in the first seconds after turning it on can be
 * missed.
 */
function createVoiceMuteDictation({ micWatcher, voiceMuter, logger }) {
  let stops = 0;

  async function start(options = {}) {
    try {
      const key = typeof options.key === "string" ? options.key.trim() : "";
      if (!key) {
        return { muted: false, reason: "no-key" };
      }

      const stopsBefore = stops;
      await micWatcher.whenFirstReading();
      if (stops !== stopsBefore) {
        return { muted: false, reason: "stopped" };
      }

      // Only act when a known voice app is actually streaming from the
      // microphone. Holding a mute key outside a call is harmless, but
      // sending pointless keystrokes into whatever has focus is not.
      const activeApps = micWatcher.getActiveApps();
      if (activeApps.length === 0) {
        return { muted: false, reason: "no-call" };
      }

      const muted = await voiceMuter.hold(key);
      if (muted && stops !== stopsBefore) {
        // The dictation ended while the key was going down. Its stop found
        // nothing to release, so release it here.
        await voiceMuter.release();
        return { muted: false, reason: "stopped" };
      }
      return { muted, reason: muted ? "held" : "hold-failed", apps: activeApps };
    } catch (error) {
      logger.warn("[IPC] voice-mute-start failed:", error.message);
      return { muted: false, reason: "error" };
    }
  }

  async function stop() {
    stops += 1;
    try {
      // release() is a no-op unless we are the ones holding the key, so this
      // can never unmute somebody who muted themselves.
      const released = await voiceMuter.release();
      return { released };
    } catch (error) {
      logger.warn("[IPC] voice-mute-stop failed:", error.message);
      return { released: false };
    }
  }

  return { start, stop };
}

module.exports = { createVoiceMuteDictation };
