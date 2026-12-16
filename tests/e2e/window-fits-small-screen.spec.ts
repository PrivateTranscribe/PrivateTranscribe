import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";

/**
 * The Control Panel fits a screen smaller than its usual minimum size (#217).
 *
 * The app is told its display has this work area; the real screen is never
 * changed. 954x736 is Ubuntu 24.04 at 1024x768 with the Dock and top bar, and
 * 890x568 is a 1440x900 screen at 150% with the same two.
 */

test.use({ appEnv: { PRIVATETRANSCRIBE_DIAG_DISABLE_OVERLAY_WINDOW: "1" } });

const SMALL_SCREENS = [
  { x: 70, y: 32, width: 954, height: 736 },
  { x: 70, y: 32, width: 890, height: 568 },
];
type Area = (typeof SMALL_SCREENS)[number];

/**
 * On a screen this small the desktop may open the window maximised. The app
 * leaves the size of a maximised window to the desktop, so restore it first.
 */
async function restorePanel(app: ElectronApplication) {
  const stillMaximised = () =>
    app.evaluate(({ BrowserWindow }) => {
      const panel = BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().includes("panel=true")
      );
      if (panel?.isMaximized()) panel.unmaximize();
      return panel?.isMaximized();
    });
  await expect.poll(stillMaximised).toBe(false);
}

async function setWorkArea(app: ElectronApplication, workArea: Area) {
  await restorePanel(app);
  await app.evaluate(({ screen }, area) => {
    const real = screen.getPrimaryDisplay();
    const display = { ...real, id: 4242, workArea: area, workAreaSize: area };
    screen.getDisplayMatching = () => display;
    screen.emit("display-metrics-changed", {}, display, ["workArea"]);
  }, workArea);
}

const panelBounds = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => {
    const panel = BrowserWindow.getAllWindows().find((win) =>
      win.webContents.getURL().includes("panel=true")
    );
    return panel?.getBounds();
  });

/** Visible controls whose box runs past the window's left or right edge. */
const cutOff = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("button, input, [role=switch], [role=combobox], h1, h2")]
      .filter((el) => {
        const box = el.getBoundingClientRect();
        if (!box.width || !box.height || !(el as HTMLElement).checkVisibility()) return false;
        return box.right > window.innerWidth + 1 || box.left < -1;
      })
      .map((el) => el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 40))
  );

const PAGES = [
  "Home",
  "Transcribe File",
  "Dictation",
  "History",
  "Dictionary",
  "Read Aloud",
  "AI Enhancement",
  "Settings",
];

for (const area of SMALL_SCREENS) {
  const size = `${area.width}x${area.height}`;

  test(`every page fits a ${size} work area`, async ({ controlPanel: page, electronApp }) => {
    await setWorkArea(electronApp, area);
    await expect.poll(() => panelBounds(electronApp)).toEqual(area);

    const problems: Record<string, unknown> = {};
    for (const name of PAGES) {
      await page.getByRole("button", { name, exact: true }).first().click();
      await page.waitForTimeout(400);
      const found = await cutOff(page);
      if (found.length) problems[name] = found;
      if (process.env.PT_PROOF_DIR) {
        await page.screenshot({
          path: `${process.env.PT_PROOF_DIR}/${size}-${name.replace(/ /g, "-")}.png`,
          animations: "disabled",
        });
      }
    }
    expect(problems).toEqual({});
  });

  test.describe("first-run setup", () => {
    test.use({ completeOnboarding: false });

    test(`reaches its bottom buttons on a ${size} work area`, async ({
      controlPanel: page,
      electronApp,
    }) => {
      await setWorkArea(electronApp, area);
      await expect.poll(() => panelBounds(electronApp)).toEqual(area);

      for (let step = 0; step <= 5; step++) {
        await page.evaluate((n) => localStorage.setItem("onboardingCurrentStep", String(n)), step);
        await page.reload({ waitUntil: "domcontentloaded" });
        const forward = page.getByRole("button", {
          name: /^(Next|Start Dictating|Checking\.\.\.)$/,
        });
        await expect(forward, `step ${step}`).toBeInViewport({ ratio: 1 });
        expect(await cutOff(page), `step ${step}`).toEqual([]);
        if (process.env.PT_PROOF_DIR) {
          await page.screenshot({
            path: `${process.env.PT_PROOF_DIR}/${size}-setup-${step}.png`,
            animations: "disabled",
          });
        }
      }
    });
  });
}
