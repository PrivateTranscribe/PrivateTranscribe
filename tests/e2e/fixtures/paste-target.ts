import type { ElectronApplication } from "@playwright/test";

/**
 * A text field in a window the app under test opens itself, for timing the
 * real paste: the paste helper, the clipboard handoff and Ctrl+V.
 *
 * This touches the desktop. The window takes the foreground, and the app's
 * paste writes the system clipboard for a moment before restoring it. Run it
 * only while nobody is using the PC. Two guards keep a paste out of any other
 * window:
 *   - the paste handler refuses unless this window has the focus, and
 *   - each run ends the benchmark when the text did not land in the field.
 * The app's own clipboard writes are stubbed, so a refused paste cannot leave
 * the dictated text on the clipboard. Known gap: the helper sends Ctrl+V to
 * whatever is in the foreground if the focus moves in the 60-150 ms between
 * the guard and the key press.
 */

type TargetGlobals = {
  __ptPasteTarget?: {
    window: import("electron").BrowserWindow;
    refused: number;
    next?: Promise<{ at?: number; refused?: boolean } | null>;
    onRefused?: () => void;
    clipboardBefore: unknown;
    manager: any;
  };
};

const PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<title>PrivateTranscribe paste target</title>
<textarea autofocus style="width:96vw;height:90vh"></textarea>
<script>
  const field = document.querySelector("textarea");
  window.__ptInputAt = null;
  field.addEventListener("input", () => {
    if (window.__ptInputAt === null) window.__ptInputAt = Date.now();
  });
  window.__ptReset = () => { field.value = ""; window.__ptInputAt = null; field.focus(); };
  window.__ptNextInput = () =>
    new Promise((resolve) => field.addEventListener("input", () => resolve(Date.now()), { once: true }));
</script>`)}`;

/**
 * Open the target window, keep the user's clipboard aside, and put a focus
 * guard in front of the app's own paste handler.
 */
export async function openPasteTarget(app: ElectronApplication): Promise<void> {
  await app.evaluate(async ({ BrowserWindow, ipcMain }, page) => {
    const g = globalThis as unknown as TargetGlobals & {
      __ptE2eRequire: (p: string) => any;
    };
    // The same code the app's paste-text handler runs.
    const ClipboardManager = g.__ptE2eRequire("src/helpers/clipboard.js");
    const manager = new ClipboardManager();
    const clipboardBefore = await manager._snapshotClipboard();
    const window = new BrowserWindow({ width: 640, height: 320, show: true });
    await window.loadURL(page);
    g.__ptPasteTarget = { window, refused: 0, clipboardBefore, manager };

    ipcMain.removeHandler("paste-text");
    ipcMain.handle("paste-text", async (_event, text, options) => {
      const target = g.__ptPasteTarget!;
      if (target.window.isDestroyed() || !target.window.isFocused()) {
        target.refused += 1;
        target.onRefused?.();
        // Preserved: the app then leaves the clipboard alone.
        return { delivered: false, refused: true, clipboardPreserved: true, method: "e2e-guard" };
      }
      return target.manager.pasteText(text, options);
    });
    ipcMain.removeHandler("write-clipboard");
    ipcMain.handle("write-clipboard", async () => true);
  }, PAGE);
}

/**
 * Empty the field and bring its window to the front. Throws when Windows will
 * not hand it the focus within two seconds: the paste must not go anywhere else.
 */
export async function focusPasteTarget(app: ElectronApplication): Promise<void> {
  const focused = await app.evaluate(async ({ app: electronApp }) => {
    const target = (globalThis as unknown as TargetGlobals).__ptPasteTarget!;
    await target.window.webContents.executeJavaScript("window.__ptReset()");
    target.window.show();
    electronApp.focus({ steal: true });
    target.window.focus();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (target.window.isFocused()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  });
  if (!focused) throw new Error("the paste target window could not take the focus; stopping");
}

/**
 * Get ready for the next paste: one promise in main that settles when the
 * field gets input, when the guard refuses the paste, or after 90 s.
 */
export async function armPasteTarget(app: ElectronApplication): Promise<void> {
  await app.evaluate(() => {
    const target = (globalThis as unknown as TargetGlobals).__ptPasteTarget!;
    const input = target.window.webContents
      .executeJavaScript("window.__ptNextInput()")
      .then((at: number) => ({ at }));
    const refused = new Promise<{ refused: true }>((resolve) => {
      target.onRefused = () => resolve({ refused: true });
    });
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 90_000));
    target.next = Promise.race([input, refused, timeout]);
  });
}

/** Wait for what armPasteTarget armed: the input time in epoch ms, or a refusal. */
export function awaitPasteTarget(
  app: ElectronApplication
): Promise<{ at?: number; refused?: boolean } | null> {
  return app.evaluate(() => (globalThis as unknown as TargetGlobals).__ptPasteTarget!.next!);
}

/** When the pasted text reached the field, in epoch ms, and the text. */
export function readPasteTarget(
  app: ElectronApplication
): Promise<{ inputAt: number | null; text: string; refused: number; focused: boolean }> {
  return app.evaluate(async () => {
    const target = (globalThis as unknown as TargetGlobals).__ptPasteTarget!;
    const state = await target.window.webContents.executeJavaScript(
      "({ inputAt: window.__ptInputAt, text: document.querySelector('textarea').value })"
    );
    return { ...state, refused: target.refused, focused: target.window.isFocused() };
  });
}

/** Close the window and put the user's clipboard back as it was. */
export async function closePasteTarget(app: ElectronApplication): Promise<void> {
  await app.evaluate(async () => {
    const g = globalThis as unknown as TargetGlobals & { __ptE2eRequire: (p: string) => any };
    const target = g.__ptPasteTarget;
    if (!target) return;
    await target.manager._restoreClipboard(target.clipboardBefore);
    if (!target.window.isDestroyed()) target.window.destroy();
    g.__ptPasteTarget = undefined;
  });
}
