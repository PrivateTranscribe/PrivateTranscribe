import { expect, test } from "./fixtures/electron-app";

/**
 * The Control Panel waits for its renderer to report a first real paint before
 * it shows. A renderer that never reports must still end on screen: on GNOME
 * Wayland the report never came (a hidden window gets no animation frames), and
 * the fallback timer was cancelled when the page finished loading, so the
 * window stayed hidden for good (#182).
 *
 * The diagnostic flag makes the main process ignore the report, so only the
 * fallback can show the window. A login launch that asked for the tray or the
 * taskbar must not be shown by that fallback.
 */
test.use({ appEnv: { PRIVATETRANSCRIBE_DIAG_DROP_CONTROL_PANEL_PAINT_REPORT: "1" } });

// A real Linux desktop session; under xvfb-run nothing minimises windows.
const HAS_WINDOW_MANAGER = process.platform !== "linux" || Boolean(process.env.XDG_CURRENT_DESKTOP);
const IS_WAYLAND =
  process.env.XDG_SESSION_TYPE === "wayland" || Boolean(process.env.WAYLAND_DISPLAY);
// Whether a login start really leaves the panel minimised. On Linux that needs a
// window manager, and on Wayland the panel opens instead (#184).
const LOGIN_MINIMISES = process.platform !== "linux" || (HAS_WINDOW_MANAGER && !IS_WAYLAND);

type ElectronApp = Parameters<Parameters<typeof test>[2]>[0]["electronApp"];
type PanelState = {
  loaded: boolean;
  visible: boolean;
  minimized: boolean;
  background: string;
} | null;

// These specs read the window from the main process only. The controlPanel
// fixture opens the panel itself, which would hide the very thing under test.
function readPanel(electronApp: ElectronApp): Promise<PanelState> {
  return electronApp.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find((w) =>
      w.webContents.getURL().includes("panel=true")
    );
    return win
      ? {
          loaded: !win.webContents.isLoading(),
          visible: win.isVisible(),
          minimized: win.isMinimized(),
          background: win.getBackgroundColor().toLowerCase(),
        }
      : null;
  });
}

async function waitForPanelLoaded(electronApp: ElectronApp) {
  await expect
    .poll(async () => (await readPanel(electronApp))?.loaded, { timeout: 30_000 })
    .toBe(true);
}

// The fallback fires 5 s after the window is created.
const PAST_FALLBACK_MS = 7_000;

test("the Control Panel appears even when its renderer never reports a paint", async ({
  electronApp,
}) => {
  await waitForPanelLoaded(electronApp);

  // Windows starts the panel minimised to the taskbar, Linux and macOS show
  // it. Either way it must leave the hidden state; allow for a slow start on
  // top of the 5 s fallback.
  await expect
    .poll(
      async () => {
        const panel = await readPanel(electronApp);
        return Boolean(panel?.visible || panel?.minimized);
      },
      { timeout: 15_000 }
    )
    .toBe(true);

  // A forced show opens on the product's dark background, never white.
  expect((await readPanel(electronApp))?.background).toBe("#080908");
});

test.describe("login launch to the tray", () => {
  test.use({ appArgs: ["--launch-at-login", "--startup-mode=tray"] });

  test("the fallback leaves the Control Panel hidden", async ({ electronApp }) => {
    await waitForPanelLoaded(electronApp);
    await new Promise((resolve) => setTimeout(resolve, PAST_FALLBACK_MS));
    const panel = await readPanel(electronApp);
    if (process.platform === "linux") {
      // The fixture runs without a tray, and on Linux a tray start with no tray
      // host starts minimised instead (or opens, on Wayland), so the panel is never
      // out of reach (#184).
      expect(LOGIN_MINIMISES ? panel?.minimized : panel?.visible).toBe(true);
      return;
    }
    expect(panel?.visible).toBe(false);
    expect(panel?.minimized).toBe(false);
  });
});

test.describe("login launch to the taskbar", () => {
  test.use({ appArgs: ["--launch-at-login", "--startup-mode=minimized"] });
  test("the fallback never opens the Control Panel as a normal window", async ({ electronApp }) => {
    await waitForPanelLoaded(electronApp);
    await new Promise((resolve) => setTimeout(resolve, PAST_FALLBACK_MS));
    const panel = await readPanel(electronApp);
    // xvfb has no window manager to minimise a window, so there the check is only
    // that the panel was put on screen to be minimised. On Wayland it opens on
    // purpose, since a minimised start there can come back black (#184).
    if (!LOGIN_MINIMISES) {
      expect(panel?.visible).toBe(true);
      return;
    }
    expect(panel?.visible && !panel?.minimized).toBe(false);
  });
});
