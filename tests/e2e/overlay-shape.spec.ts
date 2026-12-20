import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import {
  configureLocalWhisperDictation,
  recordingHalo,
  toggleDictation,
} from "./fixtures/app-drive";
import { expect, test } from "./fixtures/electron-app";
import { NOT_GNOME_WAYLAND } from "./fixtures/desktop-session";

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
type Recorded = {
  __ptE2eShape?: Rect[];
  __ptE2eShapeCalls?: number;
  __ptE2eShapeSetAt?: number;
  __ptE2eDrawnCalls?: number;
  __ptE2eConverse?: { state: string; player: { playIndex: number; total: number } | null };
};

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
        const seen = globalThis as unknown as Recorded;
        seen.__ptE2eShape = rects;
        seen.__ptE2eShapeCalls = (seen.__ptE2eShapeCalls ?? 0) + 1;
        seen.__ptE2eShapeSetAt = Date.now();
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

/**
 * How many visible pixels of the picture lie outside these regions. The shape is
 * in the app's units and the picture in pixels, two to a unit on a GNOME screen
 * at 150 %. A pixel the edge only partly covers counts as held.
 */
const pixelsOutside = (app: ElectronApplication, png: string, shape: Rect[]): Promise<number> =>
  app.evaluate(
    ({ BrowserWindow, nativeImage }, { png, shape, visible }) => {
      const image = nativeImage.createFromBuffer(Buffer.from(png, "base64"));
      const { width, height } = image.getSize();
      const overlay = BrowserWindow.getAllWindows().find(
        (win) => !win.webContents.getURL().includes("panel=true")
      )!;
      const scale = width / overlay.getContentBounds().width;
      const pixels = image.toBitmap();
      let outside = 0;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          if (pixels[(y * width + x) * 4 + 3] <= visible) continue;
          const held = shape.some(
            (r) =>
              x >= Math.floor(r.x * scale) &&
              x < Math.ceil((r.x + r.width) * scale) &&
              y >= Math.floor(r.y * scale) &&
              y < Math.ceil((r.y + r.height) * scale)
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
  const holdsButton = shape.some(
    (r) =>
      r.x <= IDLE.x &&
      r.y <= IDLE.y &&
      r.x + r.width >= IDLE.x + IDLE.width &&
      r.y + r.height >= IDLE.y + IDLE.height
  );
  expect(holdsButton, `${state}: the button takes clicks`).toBe(true);
  return { png, shape };
}

/** Longer than one round of the overlay's slowest endless animation here, 3.2 s. */
const WATCHED_MS = 4_000;

/**
 * A state that lasts. Its animations never end, so a shape that followed one
 * would be set on every frame, and a page that kept looking would cost a laptop
 * its battery. The first moment is left to the entrance.
 */
async function expectSteady(app: ElectronApplication, overlay: Page, state: string) {
  await overlay.waitForTimeout(700);
  const shapesSet = () =>
    app.evaluate(() => (globalThis as unknown as Recorded).__ptE2eShapeCalls ?? 0);
  const before = await shapesSet();
  const until = Date.now() + WATCHED_MS;
  while (Date.now() < until) await expectAllInsideShape(app, overlay, state);

  // The page asks for the running animations each time it measures itself.
  const measured = await overlay.evaluate(async () => {
    let count = 0;
    const real = document.getAnimations.bind(document);
    document.getAnimations = () => ((count += 1), real());
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    document.getAnimations = real;
    return count;
  });
  const shapes = (await shapesSet()) - before;
  expect({ shapes, measured }, `${state}: nothing changed, so nothing is done`).toEqual({
    shapes: 0,
    measured: 0,
  });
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

/** An answer the app waits for, held back until the test has seen the waiting. */
type Held = { __ptE2eRelease: () => void };
const release = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as Held).__ptE2eRelease());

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

  test("the shape lets a closed menu go only once it is painted away", async ({
    electronApp,
    overlayWindow,
  }) => {
    await button(overlayWindow).dispatchEvent("contextmenu");
    await expect(overlayWindow.getByRole("button", { name: "Hide overlay" })).toBeVisible();
    await overlayWindow.waitForTimeout(700);
    const goneAt = await overlayWindow.evaluate(
      () =>
        new Promise<number>((resolve) => {
          const open = () => document.body.innerText.includes("Hide overlay");
          new MutationObserver(() => open() || resolve(Date.now())).observe(document.body, {
            subtree: true,
            childList: true,
          });
          document
            .querySelector('[aria-label="Dictation overlay"]')!
            .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
        })
    );
    await backToIdle(electronApp);
    const cutAt = await electronApp.evaluate(
      () => (globalThis as unknown as Recorded).__ptE2eShapeSetAt!
    );
    expect(cutAt - goneAt).toBeGreaterThanOrEqual(100);
  });

  test("a shorter submenu stays open under a mouse that did not move", async ({
    overlayWindow,
  }) => {
    await button(overlayWindow).dispatchEvent("contextmenu");
    const row = (await overlayWindow.getByRole("button", { name: "Hide overlay" }).boundingBox())!;
    const pressed = { x: row.x + 20, y: row.y + row.height / 2 };
    await overlayWindow.mouse.click(pressed.x, pressed.y);
    const hide = overlayWindow.getByRole("button", { name: "Hide for 1 hour" });
    await expect(hide).toBeVisible();

    // The window system says the mouse left, because the shape under it went away.
    const mouse = (type: string, x: number, y: number) =>
      overlayWindow.evaluate(
        (at) =>
          document.documentElement.dispatchEvent(
            new MouseEvent(at.type, { clientX: at.x, clientY: at.y })
          ),
        { type, x, y }
      );
    await mouse("mouseleave", pressed.x, pressed.y);
    await overlayWindow.waitForTimeout(3_000);
    await expect(hide).toBeVisible();

    // A mouse that came back and left is a user who left.
    await mouse("mouseenter", pressed.x, pressed.y + 120);
    await mouse("mouseleave", 30, pressed.y + 120);
    await expect(hide).toHaveCount(0, { timeout: 2_000 });
  });

  test("hover keeps the shape of the button alone", async ({ electronApp, overlayWindow }) => {
    await backToIdle(electronApp);
    await overlayWindow.mouse.move(IDLE.x + 26, IDLE.y + 26);
    await expectSteady(electronApp, overlayWindow, "hover");
    expect(await readShape(electronApp)).toEqual([IDLE]);
  });

  test("processing holds its shape still", async ({ electronApp, overlayWindow }) => {
    // The engine answers when the test lets it, so the state lasts.
    await electronApp.evaluate(({ ipcMain }) => {
      const answer = new Promise((resolve) => {
        (globalThis as unknown as Held).__ptE2eRelease = () =>
          resolve({ success: false, message: "No audio detected" });
      });
      ipcMain.removeHandler("transcribe-local-whisper");
      ipcMain.handle("transcribe-local-whisper", () => answer);
    });
    await configureLocalWhisperDictation(overlayWindow);
    await toggleDictation(electronApp);
    await expect(recordingHalo(overlayWindow)).toHaveCount(1, { timeout: 30_000 });
    await overlayWindow.waitForTimeout(2_000);
    await toggleDictation(electronApp);
    await expect(button(overlayWindow)).toHaveCSS("cursor", "not-allowed", { timeout: 15_000 });
    // A slow first dictation says why, and that message needs its place too.
    const message = overlayWindow.getByText("Loading the speech model");
    await expect(message).toBeVisible({ timeout: 15_000 });
    await expectAllInsideShape(electronApp, overlayWindow, "processing, with a message");
    await expect(message).toHaveCount(0, { timeout: 15_000 });
    await expectSteady(electronApp, overlayWindow, "processing");
    expect(await readShape(electronApp)).toEqual([IDLE]);
    await release(electronApp);
    await expect(button(overlayWindow)).toHaveCSS("cursor", "pointer");
  });

  test("Read Aloud holds its shape still, preparing and reading", async ({
    electronApp,
    overlayWindow,
  }) => {
    // Ten seconds of quiet per sentence stand in for the voice, once let go.
    await electronApp.evaluate(({ ipcMain }) => {
      const ready = new Promise<void>((resolve) => {
        (globalThis as unknown as Held).__ptE2eRelease = resolve;
      });
      for (const [channel, answer] of Object.entries({
        "readaloud-load-engine": () => ({ success: true }),
        "readaloud-split": () => ["One sentence.", "Another sentence."],
        "readaloud-synth": () =>
          ready.then(() => ({
            pcm: new Float32Array(240_000),
            sampleRate: 24_000,
            synthMs: 1,
            wordTimings: [],
          })),
      })) {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, answer);
      }
    });
    await sendToOverlay(electronApp, "readaloud-speak", { text: "One sentence. Another." });
    const player = overlayWindow.getByTestId("readaloud-overlay-player");
    await expect(player).toContainText("Preparing");
    await expectSteady(electronApp, overlayWindow, "Read Aloud preparing");

    await release(electronApp);
    await expect(player.getByRole("button", { name: "Pause reading" })).toBeVisible();
    await expectSteady(electronApp, overlayWindow, "Read Aloud reading");

    await player.getByRole("button", { name: "Stop reading" }).click();
    await expect(player).toHaveCount(0);
    await backToIdle(electronApp);
  });

  test("Converse holds its shape still in each state", async ({ electronApp, overlayWindow }) => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("converse-get-state");
      ipcMain.handle("converse-get-state", () => ({
        running: true,
        ...(globalThis as unknown as Recorded).__ptE2eConverse,
      }));
    });
    const pill = overlayWindow.getByTestId("converse-overlay-state");
    for (const [state, player] of [
      ["listening", null],
      ["thinking", null],
      ["speaking", { playIndex: 1, total: 4 }],
    ] as const) {
      await electronApp.evaluate(
        (_electron, next) => void ((globalThis as unknown as Recorded).__ptE2eConverse = next),
        { state, player }
      );
      await sendToOverlay(electronApp, "converse-turn-end", {});
      await expect(pill).toHaveAttribute("data-state", state);
      await expectSteady(electronApp, overlayWindow, `Converse ${state}`);
    }
    await electronApp.evaluate(
      () =>
        void ((globalThis as unknown as Recorded).__ptE2eConverse = {
          state: "stopped",
          player: null,
        })
    );
    await expect(pill).toHaveCount(0);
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
    await overlayWindow.waitForTimeout(500);
    const { png } = await expectAllInsideShape(electronApp, overlayWindow, "new sign");
    expect(await pixelsOutside(electronApp, png, [IDLE])).toBeGreaterThan(0);

    await overlayWindow.evaluate(() => document.querySelector("#new-sign")!.remove());
    await backToIdle(electronApp);
  });

  test("a sign that never stops growing and shrinking is held at its largest", async ({
    electronApp,
    overlayWindow,
  }) => {
    await overlayWindow.evaluate(() => {
      const sign = document.createElement("div");
      sign.id = "pulsing-sign";
      sign.style.cssText =
        "position:fixed;left:150px;top:150px;width:60px;height:60px;background:#111";
      document.querySelector(".dictation-window")!.append(sign);
      sign.animate([{ transform: "scale(1)" }, { transform: "scale(2)" }], {
        duration: 400,
        iterations: Infinity,
        direction: "alternate",
      });
    });
    // One round has to be seen first.
    await overlayWindow.waitForTimeout(500);
    await expectSteady(electronApp, overlayWindow, "pulsing sign");
    const held = (await readShape(electronApp)).find((r) => r.y < IDLE.y)!;
    expect(held.width).toBeGreaterThanOrEqual(118);
    expect(held.width).toBeLessThanOrEqual(122);

    await overlayWindow.evaluate(() => document.querySelector("#pulsing-sign")!.remove());
    await backToIdle(electronApp);
  });
});

test.describe("everywhere else", () => {
  test.use({ appEnv: NOT_GNOME_WAYLAND });

  test("the page never measures itself and the window has no shape", async ({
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
});
