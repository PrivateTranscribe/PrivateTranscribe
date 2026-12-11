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
 * pasted all of it into whatever window was in front by then. A hands-free
 * recording started by a tap ran on the same way. Both are now discarded like
 * a cancel: nothing is transcribed, pasted or kept in History. No existing
 * path keeps a recording in History without pasting it.
 *
 * The key listener also notices a lost release by itself, for a UAC prompt or
 * Ctrl+Alt+Del too, but only after half a second. The lock event is at once.
 *
 * @returns {() => void} removes the handler.
 */
function discardDictationOnLock({ powerMonitor, gestureController, windowManager, logger }) {
  const onLock = () => {
    if (gestureController.discard()) {
      logger.info("[Activation] The PC locked while the dictation key was held; press discarded");
    }
    // Whatever is still recording, such as a hands-free dictation a tap began.
    windowManager.sendDiscardDictation();
  };
  powerMonitor.on("lock-screen", onLock);
  return () => powerMonitor.removeListener("lock-screen", onLock);
}

module.exports = { createWindowsHoldDictation, discardDictationOnLock };
