import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { toggleDictation } from "./fixtures/app-drive";

/**
 * Where a recording's CPU goes. Switches one thing off at a time in the live
 * overlay and reports CPU time per process for each window, so a fix goes after
 * the part that costs. Nothing here changes the app; the switches are style and
 * script overrides in the running page.
 *
 *   npx playwright test --config playwright-measure.config.ts tests/e2e/overlay-recording-breakdown.measure.ts
 */

const WINDOW_S = Number(process.env.PT_MEASURE_WINDOW_S || 15);

test.use({
  fakeAudioCaptureFile: path.resolve("tests/fixtures/dictation/banana.wav"),
  seedWhisperModels: ["base"],
});

async function cpuByRole(app: ElectronApplication) {
  return app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const roles = new Map<number, string>();
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      roles.set(
        win.webContents.getOSProcessId(),
        win.webContents.getURL().includes("panel=true") ? "panel" : "overlay"
      );
    }
    const out: Record<string, number> = {};
    for (const m of electronApp.getAppMetrics()) {
      const role =
        roles.get(m.pid) ?? (m.type === "Browser" ? "main" : m.type === "GPU" ? "gpu" : "other");
      out[role] = (out[role] || 0) + (m.cpu.cumulativeCPUUsage ?? 0) * 1000;
    }
    return out;
  });
}

async function window(name: string, app: ElectronApplication, overlay: Page) {
  const frames = () =>
    overlay.evaluate(() => (window as unknown as { __ptFrames: number }).__ptFrames);
  const before = await cpuByRole(app);
  const f0 = await frames();
  await new Promise((resolve) => setTimeout(resolve, WINDOW_S * 1000));
  const after = await cpuByRole(app);
  const f1 = await frames();
  const pct: Record<string, number> = {};
  for (const role of Object.keys(after)) {
    pct[role] = Math.round(((after[role] - (before[role] || 0)) / (WINDOW_S * 1000)) * 1000) / 10;
  }
  const total = Math.round(Object.values(pct).reduce((a, b) => a + b, 0) * 10) / 10;
  console.log(
    `[breakdown] ${JSON.stringify({ name, totalPercentOfOneCore: total, pct, fps: Math.round((f1 - f0) / WINDOW_S) })}`
  );
}

test("where a recording's CPU goes", async ({ electronApp, overlayWindow }) => {
  await overlayWindow.evaluate(() => {
    localStorage.setItem("autoPaste", "false");
    localStorage.setItem("copyToClipboard", "false");
    localStorage.setItem("audioFeedback", "false");
    localStorage.setItem("useReasoningModel", "false");
  });
  await overlayWindow.addInitScript(() => {
    const w = window as unknown as {
      __ptFrames: number;
      __ptFreezeMeter: boolean;
    };
    w.__ptFrames = 0;
    w.__ptFreezeMeter = false;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => {
      // Frozen: the meter loop is parked, nothing else changes.
      if (w.__ptFreezeMeter) return 0;
      return raf((time) => {
        w.__ptFrames += 1;
        callback(time);
      });
    };
  });
  await overlayWindow.reload();
  await expect(overlayWindow.getByRole("button", { name: "Dictation overlay" })).toBeVisible();

  await window("idle, overlay shown", electronApp, overlayWindow);

  await toggleDictation(electronApp);
  await expect(overlayWindow.locator('div[style*="scaleY("]')).toHaveCount(5);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await window("recording, as shipped, trace screenshots on", electronApp, overlayWindow);

  // The fixture traces with screenshots, so Playwright copies and encodes every
  // frame the overlay presents. That is test cost, not app cost: the rest of
  // the windows run with a trace that keeps no screenshots or snapshots.
  await electronApp.context().tracing.stop();
  await electronApp.context().tracing.start({ screenshots: false, snapshots: false });
  await window("recording, as shipped", electronApp, overlayWindow);

  const ring = '[style*="ring-pulse"] { animation: none !important; }';
  const blur = ".overlay-shell { backdrop-filter: none !important; }";
  const setOverride = (css: string) =>
    overlayWindow.evaluate((content) => {
      let tag = document.getElementById("pt-breakdown");
      if (!tag) {
        tag = document.createElement("style");
        tag.id = "pt-breakdown";
        document.head.appendChild(tag);
      }
      tag.textContent = content;
    }, css);

  await setOverride(ring);
  await window("recording, ring pulse off", electronApp, overlayWindow);
  await setOverride(blur);
  await window("recording, backdrop blur off", electronApp, overlayWindow);
  await setOverride(`${ring}
${blur}`);
  await window("recording, ring pulse and blur off", electronApp, overlayWindow);
  await setOverride("* { animation: none !important; transition: none !important; }");
  await window("recording, every CSS animation and transition off", electronApp, overlayWindow);
  await setOverride("");
  await window("recording, as shipped again", electronApp, overlayWindow);

  await overlayWindow.evaluate(() => {
    (window as unknown as { __ptFreezeMeter: boolean }).__ptFreezeMeter = true;
  });
  await window("recording, meter loop parked", electronApp, overlayWindow);

  await overlayWindow.keyboard.press("Escape");
});
