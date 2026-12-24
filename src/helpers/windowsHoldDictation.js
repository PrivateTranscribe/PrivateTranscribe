const { watchLinuxScreenLock } = require("./linuxScreenLock");

/**
 * The Windows hotkey's tap and hold callbacks for ActivationGestureController,
 * turned into dictation messages for the overlay.
 *
 * Each hold gets a number that travels with its start-dictation and
 * cancel-dictation, so a cancel can only discard the recording its own start
 * began, never a hands-free dictation that was already running.
 *
 * With the overlay off, the window is created for each dictation, and a message
 * sent while it loads is lost. A hold's start arrives once the window is ready,
 * so its stop or cancel is sent again then. Cancellation is remembered per hold:
 * a newer hold that begins during the load must not hide that an older one was
 * cancelled, or the older hold's recording would run unseen until the next use
 * of the hotkey transcribed and pasted it.
 */
function createWindowsHoldDictation({ windowManager, logger }) {
  let holdStartActive = false;
  let holdToken = 0;
  // Holds cancelled before their start resolved. Each entry goes once its
  // start has resolved and the cancel has been sent again.
  const cancelledHolds = new Set();

  return {
    onTap: () => {
      logger.debug("[Activation] Tap completed");
      windowManager.sendToggleDictation();
    },
    onHoldStart: () => {
      logger.debug("[Activation] Hold threshold reached");
      holdStartActive = true;
      holdToken += 1;
      const thisHold = holdToken;
      Promise.resolve(windowManager.sendStartDictation(thisHold))
        .then(() => {
          // The key can be released while a hidden overlay is still loading.
          // Re-send cancel or stop after startup completes so a recording
          // cannot keep running and audio cannot stay ducked.
          if (cancelledHolds.delete(thisHold)) {
            windowManager.sendCancelDictation(thisHold);
          } else if (!holdStartActive) {
            windowManager.sendStopDictation();
          }
        })
        .catch((error) => {
          cancelledHolds.delete(thisHold);
          holdStartActive = false;
          windowManager.sendStopDictation();
          logger.warn("[Activation] Failed to start hold dictation", {
            error: error?.message || String(error),
          });
        });
    },
    onHoldEnd: () => {
      logger.debug("[Activation] Hold released");
      holdStartActive = false;
      windowManager.sendStopDictation();
    },
    // The listener found the hold was part of another shortcut or a mouse
    // action, so its recording is thrown away and nothing is pasted.
    onHoldCancel: () => {
      logger.debug("[Activation] Hold cancelled");
      holdStartActive = false;
      cancelledHolds.add(holdToken);
      windowManager.sendCancelDictation(holdToken);
    },
  };
}

/**
 * Ends any dictation recording the moment the PC locks, with nothing pasted.
 *
 * A held key's release never reaches the key listener on the lock screen, so
 * the recording ran on through the lock and the next release transcribed and
 * pasted all of it into whatever window was in front by then. Now a held
 * key's press is discarded like a cancel. A hands-free recording a tap
 * started ends too; the overlay keeps its text in History and on the
 * clipboard without pasting it (useAudioRecording's handleDiscard).
 *
 * The key listener also notices a lost release by itself, for a UAC prompt or
 * Ctrl+Alt+Del too, but only after half a second. The lock event is at once.
 *
 * @returns {() => void} removes the handler.
 */
function discardDictationOnLock({ powerMonitor, gestureController, windowManager, logger }) {
  const onLock = () => discardHeldDictation({ gestureController, windowManager, logger });
  powerMonitor.on("lock-screen", onLock);
  return () => powerMonitor.removeListener("lock-screen", onLock);
}

/**
 * The same on GNOME, where Electron reports no lock. The unlock is passed on
 * too: the overlay keeps its "PC locked" notice until it hears of one.
 */
function discardDictationOnLinuxLock({ gestureController, windowManager, logger, ...watch }) {
  return watchLinuxScreenLock({
    ...watch,
    logger,
    onLock: () => discardHeldDictation({ gestureController, windowManager, logger }),
    onUnlock: () => windowManager.notifyScreenUnlocked(),
  });
}

/** Discard the dictation the screen lock interrupted. */
function discardHeldDictation({ gestureController, windowManager, logger }) {
  // The overlay hears of the lock first, while it still knows which hold
  // began its recording: a cancel sent first would clear that, and a
  // recording still starting would then be kept instead of discarded.
  windowManager.sendDiscardDictation();
  if (gestureController.discard()) {
    logger.info("[Activation] The PC locked while the dictation key was held; press discarded");
  }
}

module.exports = {
  createWindowsHoldDictation,
  discardDictationOnLock,
  discardDictationOnLinuxLock,
};
