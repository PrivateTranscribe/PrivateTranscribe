// Lets a quit wait for an API key that is not on disk yet.
//
// A key is saved once typing has settled, and the write itself takes a moment,
// longest while a keyring answers. Without this, quitting or installing an
// update right after a key was entered lost it. A window reports when it has a
// key waiting, so a quit with nothing to save asks nobody and waits for nothing.

/** GNOME's keyring window can stay open for ever; a quit does not. */
const FLUSH_LIMIT_MS = 3000;

function createApiKeySaveFlush({ ipcMain, limitMs = FLUSH_LIMIT_MS }) {
  const pending = new Set();
  const watched = new WeakSet();
  let settled = [];

  const done = (sender) => {
    pending.delete(sender);
    if (pending.size > 0) return;
    for (const resolve of settled) resolve();
    settled = [];
  };

  ipcMain.on("api-key-saves-pending", ({ sender }, isPending) => {
    if (!isPending) {
      done(sender);
      return;
    }
    pending.add(sender);
    if (watched.has(sender)) return;
    watched.add(sender);
    // A page that is gone can no longer report that it is done.
    for (const event of ["destroyed", "render-process-gone", "did-navigate"]) {
      sender.on(event, () => done(sender));
    }
  });

  /** Save the waiting keys now. Resolves once they are saved, or at the limit. */
  return function flushApiKeySaves() {
    if (pending.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, limitMs);
      settled.push(() => {
        clearTimeout(timer);
        resolve();
      });
      for (const sender of [...pending]) {
        if (sender.isDestroyed()) done(sender);
        else sender.send("flush-api-key-saves");
      }
    });
  };
}

module.exports = { createApiKeySaveFlush, FLUSH_LIMIT_MS };
