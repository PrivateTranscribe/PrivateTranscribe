import { expect, test } from "./fixtures/electron-app";

// A Windows login launch passes `--launch-at-login --startup-mode=<mode>` from the
// Run key. The mode is about the control panel only. The dictation overlay has to
// show up on every launch, or the user boots into a PC with no floating button
// until the first hotkey press.
type WindowState = {
  url: string;
  visible: boolean;
  minimized: boolean;
};

async function readWindows(
  electronApp: Parameters<Parameters<typeof test>[2]>[0]["electronApp"]
): Promise<WindowState[]> {
  return electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().map((win) => ({
      url: win.webContents.getURL(),
      visible: win.isVisible(),
      minimized: win.isMinimized(),
    }))
  );
}

function overlayOf(windows: WindowState[]) {
  return windows.find((w) => !w.url.includes("panel=true"));
}

function panelOf(windows: WindowState[]) {
  return windows.find((w) => w.url.includes("panel=true"));
}

// A real Linux desktop session; under xvfb-run nothing minimises windows.
const HAS_WINDOW_MANAGER = process.platform !== "linux" || Boolean(process.env.XDG_CURRENT_DESKTOP);
const IS_WAYLAND =
  process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
// Whether a login start really leaves the panel minimised. On Linux that needs a
// window manager, and on Wayland the panel opens instead (#184).
const LOGIN_MINIMISES = process.platform !== "linux" || (HAS_WINDOW_MANAGER && !IS_WAYLAND);

test.describe("login launch, tray mode", () => {
  test.use({ appArgs: ["--launch-at-login", "--startup-mode=tray"] });

  test("shows the overlay and keeps the control panel hidden", async ({
    electronApp,
    overlayWindow,
  }) => {
    await expect(overlayWindow.locator("#root")).not.toBeEmpty();
    // The overlay reveals itself on its own renderer-ready signal, so poll.
    await expect
      .poll(async () => overlayOf(await readWindows(electronApp))?.visible, { timeout: 15_000 })
      .toBe(true);

    if (process.platform === "linux") {
      // The fixture runs without a tray, and on Linux a tray start with no tray
      // host starts minimised instead (or opens, on Wayland), so the panel is never
      // out of reach (#184).
      await expect
        .poll(async () => {
          const panel = panelOf(await readWindows(electronApp));
          return LOGIN_MINIMISES ? panel?.minimized : panel?.visible;
        })
        .toBe(true);
    } else {
      const panel = panelOf(await readWindows(electronApp));
      expect(panel).toBeDefined();
      expect(panel?.visible).toBe(false);
    }

    await overlayWindow.evaluate(() => window.electronAPI.openControlPanel());
    await expect.poll(async () => panelOf(await readWindows(electronApp))?.visible).toBe(true);
  });
});

test.describe("login launch, minimized mode", () => {
  test.use({ appArgs: ["--launch-at-login", "--startup-mode=minimized"] });

  test("shows the overlay and keeps the control panel minimized", async ({
    electronApp,
    overlayWindow,
  }) => {
    await expect(overlayWindow.locator("#root")).not.toBeEmpty();
    await expect
      .poll(async () => overlayOf(await readWindows(electronApp))?.visible, { timeout: 15_000 })
      .toBe(true);

    // xvfb has no window manager to minimise a window, so there the check is only
    // that the panel was put on screen to be minimised. On Wayland it opens (#184).
    await expect
      .poll(async () => {
        const panel = panelOf(await readWindows(electronApp));
        return LOGIN_MINIMISES ? panel?.minimized : panel?.visible;
      })
      .toBe(true);

    await overlayWindow.evaluate(() => window.electronAPI.openControlPanel());
    await expect.poll(async () => panelOf(await readWindows(electronApp))?.minimized).toBe(false);
    expect(panelOf(await readWindows(electronApp))?.visible).toBe(true);
  });
});

test.describe("login launch, window mode", () => {
  test.use({ appArgs: ["--launch-at-login", "--startup-mode=window"] });

  test("opens the control panel", async ({ electronApp, overlayWindow }) => {
    await expect(overlayWindow.locator("#root")).not.toBeEmpty();
    await expect.poll(async () => panelOf(await readWindows(electronApp))?.visible).toBe(true);
    expect(panelOf(await readWindows(electronApp))?.minimized).toBe(false);
  });
});
