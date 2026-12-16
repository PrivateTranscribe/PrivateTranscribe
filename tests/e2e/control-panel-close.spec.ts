import { expect, test } from "./fixtures/electron-app";

/**
 * Closing the Control Panel hides it to the tray. On Linux a tray icon needs a
 * tray host on the desktop, and without one a hidden panel has no way back but
 * starting the app again (#183), so there it is minimised instead. The fixture
 * always runs without a tray, which is the no-host case on Linux.
 */
test("closing the Control Panel keeps a way back to it", async ({ electronApp, controlPanel }) => {
  await controlPanel.waitForLoadState("load");

  await electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().includes("panel=true")
    );
    win?.close();
  });

  const readPanel = () =>
    electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().includes("panel=true")
      );
      return win && !win.isDestroyed()
        ? { exists: true, visible: win.isVisible(), minimized: win.isMinimized() }
        : { exists: false, visible: false, minimized: false };
    });

  if (process.platform === "linux") {
    // No tray host: the panel is minimised to the dock, never hidden. xvfb has
    // no window manager to minimise it, so the check is that it never hides.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const panel = await readPanel();
    expect(panel.exists).toBe(true);
    expect(panel.visible || panel.minimized).toBe(true);
  } else {
    // Windows and macOS hide it to the tray, as before.
    await expect.poll(async () => (await readPanel()).visible).toBe(false);
    const panel = await readPanel();
    expect(panel.exists).toBe(true);
    expect(panel.minimized).toBe(false);
  }
});
