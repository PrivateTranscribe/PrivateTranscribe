import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import {
  configureLocalWhisperDictation,
  recordingHalo,
  toggleDictation,
} from "./fixtures/app-drive";
import { expect, test } from "./fixtures/electron-app";

/**
 * On GNOME Wayland the overlay window is cut to what it draws: that shape
 * decides what is seen and what takes a click (#240). These tests hold the
 * overlay's own pixels against the shape the app gave the window, so a sign
 * added to the overlay that ends up outside it turns them red.
 *
 * The app only needs to believe it runs there, so Xvfb is enough. The clicks
 * themselves need a real GNOME.
 */

type Rect = { x: number; y: number; width: number; height: number };
type Recorded = { __ptE2eShape?: Rect[]; __ptE2eDrawnCalls?: number };

/** The 44 px button and its 4 px of slack: all the overlay takes when idle. */
const IDLE: Rect = { x: 174, y: 394, width: 52, height: 52 };
/** Fainter than this, out of 255, is the far tail of a shadow. */
const VISIBLE_ALPHA = 8;

/** Keep the shape the app sets, then have it set the current one again. */
async function recordShape(app: ElectronApplication, overlay: Page): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) {
      const setShape = win.setShape.bind(win);
      win.setShape = (rects) => {
        (globalThis as unknown as Recorded).__ptE2eShape = rects;
        setShape(rects);
      };
    }
  });
  await overlay.evaluate(() => window.electronAPI.refreshMainWindowInteractivity());
  await expect.poll(() => readShape(app)).not.toEqual([]);
}

const readShape = (app: ElectronApplication): Promise<Rect[]> =>
  app.evaluate(() => (globalThis as unknown as Recorded).__ptE2eShape ?? []);

const shoot = async (overlay: Page) =>
  (await overlay.screenshot({ omitBackground: true, animations: "allow" })).toString("base64");

/** How many visible pixels of the picture lie outside these regions. */
const pixelsOutside = (app: ElectronApplication, png: string, shape: Rect[]): Promise<number> =>
  app.evaluate(
    ({ nativeImage }, { png, shape, visible }) => {
      const image = nativeImage.createFromBuffer(Buffer.from(png, "base64"));
      const { width, height } = image.getSize();
      const pixels = image.toBitmap();
      let outside = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (pixels[(y * width + x) * 4 + 3] <= visible) continue;
          const held = shape.some(
            (r) => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
          );
          if (!held) outside += 1;
        }
      }
      return outside;
    },
    { png, shape, visible: VISIBLE_ALPHA }
  );

/** The picture first: while something moves the shape only grows. */
async function expectAllInsideShape(app: ElectronApplication, overlay: Page, state: string) {
  const png = await shoot(overlay);
  const shape = await readShape(app);
  expect(await pixelsOutside(app, png, shape), `${state}: visible pixels cut off`).toBe(0);
  return { png, shape };
}

const sendToOverlay = (app: ElectronApplication, channel: string, payload: unknown) =>
  app.evaluate(
    ({ BrowserWindow }, args) => {
      BrowserWindow.getAllWindows()
        .find((win) => !win.webContents.getURL().includes("panel=true"))!
        .webContents.send(args.channel, args.payload);
    },
    { channel, payload }
  );

const button = (overlay: Page) => overlay.getByRole("button", { name: "Dictation overlay" });
const backToIdle = (app: ElectronApplication) =>
  expect.poll(() => readShape(app), { timeout: 15_000 }).toEqual([IDLE]);

test.describe("on GNOME Wayland", () => {
  test.skip(process.platform !== "linux", "only the Linux app is given a shape");
  test.use({
    appEnv: { XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" },
    appArgs: ["--ozone-platform=x11"],
    fakeAudioCaptureFile: path.resolve(__dirname, "..", "..", "resources", "benchmark.wav"),
    useThrowawayHome: true,
  });

  test.beforeEach(({ electronApp, overlayWindow }) => recordShape(electronApp, overlayWindow));

  test("idle, only the button takes clicks", async ({ electronApp, overlayWindow }) => {
    await backToIdle(electronApp);
    await expectAllInsideShape(electronApp, overlayWindow, "idle");
  });

  test("the whole glow shows through a recording", async ({ electronApp, overlayWindow }) => {
    await configureLocalWhisperDictation(overlayWindow);
    await toggleDictation(electronApp);
    await expect(recordingHalo(overlayWindow)).toHaveCount(1, { timeout: 30_000 });
    let widest = 0;
    for (let i = 0; i < 15; i++) {
      const { png } = await expectAllInsideShape(electronApp, overlayWindow, `recording ${i}`);
      // The picture does hold something a shape of the button alone would cut.
      if (i === 14) expect(await pixelsOutside(electronApp, png, [IDLE])).toBeGreaterThan(0);
      widest = Math.max(
        widest,
        await recordingHalo(overlayWindow).evaluate((el) => el.getBoundingClientRect().width)
      );
      await overlayWindow.waitForTimeout(150);
    }
    // At its largest the glow is 105 px, so loud speech was among the pictures.
    expect(widest).toBeGreaterThan(90);
    await toggleDictation(electronApp);
  });

  test("a notice shows whole and gives its place back", async ({ electronApp, overlayWindow }) => {
    await sendToOverlay(electronApp, "readaloud-notice", { reason: "empty-selection" });
    await expect(overlayWindow.getByTestId("readaloud-overlay-notice")).toBeVisible();
    for (let i = 0; i < 4; i++) {
      await expectAllInsideShape(electronApp, overlayWindow, `notice ${i}`);
    }
    await expect(overlayWindow.getByTestId("readaloud-overlay-notice")).toHaveCount(0, {
      timeout: 15_000,
    });
    await backToIdle(electronApp);
  });

  test("the menu shows whole and gives its place back", async ({ electronApp, overlayWindow }) => {
    await button(overlayWindow).dispatchEvent("contextmenu");
    const menu = overlayWindow.getByRole("button", { name: "Hide overlay" });
    await expect(menu).toBeVisible();
    for (let i = 0; i < 4; i++) {
      await expectAllInsideShape(electronApp, overlayWindow, `menu ${i}`);
    }
    await button(overlayWindow).dispatchEvent("contextmenu");
    await expect(menu).toHaveCount(0);
    await backToIdle(electronApp);
  });

  test("a sign nobody told the shape about shows whole", async ({ electronApp, overlayWindow }) => {
    await overlayWindow.evaluate(() => {
      const sign = document.createElement("div");
      sign.id = "new-sign";
      sign.textContent = "A sign added later";
      sign.style.cssText =
        "position:fixed;left:40px;top:120px;padding:6px 12px;color:#fff;background:#111;" +
        "border-radius:12px;box-shadow:0 6px 18px rgba(0,0,0,.6)";
      document.querySelector(".dictation-window")!.append(sign);
    });
    await expect.poll(async () => (await readShape(electronApp)).length).toBeGreaterThan(1);
    const { png } = await expectAllInsideShape(electronApp, overlayWindow, "new sign");
    expect(await pixelsOutside(electronApp, png, [IDLE])).toBeGreaterThan(0);

    await overlayWindow.evaluate(() => document.querySelector("#new-sign")!.remove());
    await backToIdle(electronApp);
  });
});

test("everywhere else the page never measures itself and the window has no shape", async ({
  electronApp,
  overlayWindow,
}) => {
  await electronApp.evaluate(({ BrowserWindow, ipcMain }) => {
    const seen = globalThis as unknown as Recorded;
    seen.__ptE2eDrawnCalls = 0;
    ipcMain.removeHandler("set-overlay-drawn-regions");
    ipcMain.handle("set-overlay-drawn-regions", () => (seen.__ptE2eDrawnCalls! += 1));
    for (const win of BrowserWindow.getAllWindows()) {
      win.setShape = (rects) => void (seen.__ptE2eShape = rects);
    }
  });
  await overlayWindow.reload();
  await button(overlayWindow).waitFor();
  expect(await overlayWindow.evaluate(() => window.electronAPI.overlayIsShaped)).toBe(false);

  await sendToOverlay(electronApp, "readaloud-notice", { reason: "empty-selection" });
  await expect(overlayWindow.getByTestId("readaloud-overlay-notice")).toBeVisible();
  await overlayWindow.waitForTimeout(500);
  expect(
    await electronApp.evaluate(() => {
      const { __ptE2eShape: shape, __ptE2eDrawnCalls: calls } = globalThis as unknown as Recorded;
      return { shape: shape ?? null, calls };
    })
  ).toEqual({ shape: null, calls: 0 });
});
