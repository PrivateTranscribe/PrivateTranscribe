import { expect, test } from "./fixtures/electron-app";
import { installAppRequire } from "./fixtures/app-drive";
import { NOT_GNOME_WAYLAND } from "./fixtures/desktop-session";

test.use({ appEnv: NOT_GNOME_WAYLAND });

type Globals = {
  __ptE2eRequire?: (relativePath: string) => any;
  __ptProbe?: { ticks: number; windowManager: any };
};

/**
 * The hover probe reads the cursor 20 times a second so the mic button turns
 * clickable under the pointer. A snoozed overlay is hidden and has nothing to
 * hover, so the probe stops with it and starts again when it comes back (#160).
 */
test("the hover probe stops while the overlay is snoozed and resumes on show", async ({
  electronApp,
  overlayWindow,
}) => {
  await installAppRequire(electronApp);
  await electronApp.evaluate(() => {
    const g = globalThis as unknown as Globals;
    const proto = g.__ptE2eRequire!("src/helpers/windowManager.js").prototype;
    const state = { ticks: 0, windowManager: null as any };
    g.__ptProbe = state;
    const refresh = proto._refreshHoverInteractivity;
    proto._refreshHoverInteractivity = function (this: unknown, reason: string) {
      if (reason === "hover-probe") state.ticks += 1;
      return refresh.call(this, reason);
    };
    const getState = proto.getOverlayState;
    proto.getOverlayState = function (this: unknown, ...args: unknown[]) {
      state.windowManager = this;
      return getState.apply(this, args);
    };
  });
  await overlayWindow.evaluate(() =>
    (window as unknown as { electronAPI: any }).electronAPI.getOverlayState()
  );

  const ticksOver = async (ms: number) => {
    const before = await electronApp.evaluate(() => (globalThis as Globals).__ptProbe!.ticks);
    await new Promise((resolve) => setTimeout(resolve, ms));
    const after = await electronApp.evaluate(() => (globalThis as Globals).__ptProbe!.ticks);
    return after - before;
  };

  expect(await ticksOver(1000), "the probe runs while the overlay is shown").toBeGreaterThan(5);

  await electronApp.evaluate(() =>
    (globalThis as Globals).__ptProbe!.windowManager.snoozeOverlay(60 * 60 * 1000)
  );
  await expect
    .poll(() =>
      electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some(
          (w) => !w.webContents.getURL().includes("panel=true") && w.isVisible()
        )
      )
    )
    .toBe(false);
  expect(await ticksOver(1500), "no probe while the overlay is hidden").toBe(0);

  // Asked for while hidden, as the overlay's renderer does on any hover change.
  await electronApp.evaluate(() =>
    (globalThis as Globals).__ptProbe!.windowManager.setMainWindowInteractivity(false)
  );
  expect(await ticksOver(1000), "a request while hidden does not restart it").toBe(0);

  await electronApp.evaluate(() =>
    (globalThis as Globals).__ptProbe!.windowManager.setOverlayMode("shown")
  );
  expect(await ticksOver(1000), "the probe is back once the overlay is shown").toBeGreaterThan(5);
});
