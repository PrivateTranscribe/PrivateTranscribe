import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "./fixtures/electron-app";
import { installAppRequire, toggleDictation } from "./fixtures/app-drive";

/**
 * What the app costs while nobody is using it, and while it records (#160).
 *
 * Prints CPU time per process for each phase, taken from the operating system
 * (Electron's `cumulativeCPUUsage`, seconds of CPU since the process started)
 * rather than a sampled percentage, so a busy PC adds wait time but not CPU
 * time. Alongside it, counts of the work itself: hover probe ticks, IPC calls
 * per channel, animation frames and overlay layout reads. The counts are the
 * part that does not drift with whatever else the machine is doing.
 *
 * Nothing is asserted. Run it on the commit you want numbers for:
 *
 *   npx playwright test --config playwright-measure.config.ts tests/e2e/always-on-cost.measure.ts
 *
 * Results land in test-results/measure, which Playwright does not clear between
 * runs. PT_MEASURE_LABEL names the output file, PT_MEASURE_IDLE_S and
 * PT_MEASURE_RECORD_S change the window lengths (60 and 30 seconds), and
 * PT_MEASURE_LONG=1 adds a window after the panel has sat hidden for six
 * minutes, when Chromium's intensive timer throttling has set in.
 */

const IDLE_S = Number(process.env.PT_MEASURE_IDLE_S || 60);
const RECORD_S = Number(process.env.PT_MEASURE_RECORD_S || 30);
const LABEL = process.env.PT_MEASURE_LABEL || "run";
const OUT_DIR = path.resolve("test-results", "measure");

test.use({
  fakeAudioCaptureFile: path.resolve("tests/fixtures/dictation/banana.wav"),
  seedWhisperModels: ["base"],
});

type Proc = { pid: number; type: string; role: string; cpuS: number };
type Snapshot = {
  at: number;
  procs: Proc[];
  children: { pid: number; name: string; cpuS: number }[];
  ipc: Record<string, number>;
  probe: Record<string, number>;
  overlay: { frames: number; rectReads: number } | null;
  panelVisibility: string | null;
};

type MeasureGlobals = {
  __ptMeasure?: { ipc: Record<string, number>; probe: Record<string, number> };
  __ptE2eRequire?: (relativePath: string) => any;
};

/** Count every invoke per channel, and every hover-probe run per reason. */
async function installCounters(app: ElectronApplication): Promise<void> {
  await installAppRequire(app);
  await app.evaluate(({ ipcMain }) => {
    const g = globalThis as unknown as MeasureGlobals;
    if (g.__ptMeasure) return;
    const counters = { ipc: {} as Record<string, number>, probe: {} as Record<string, number> };
    g.__ptMeasure = counters;

    // Electron keeps invoke handlers in a private map. Measurement only.
    const handlers = (ipcMain as unknown as { _invokeHandlers?: Map<string, Function> })
      ._invokeHandlers;
    if (handlers) {
      for (const [channel, handler] of handlers) {
        handlers.set(channel, (...args: unknown[]) => {
          counters.ipc[channel] = (counters.ipc[channel] || 0) + 1;
          return handler(...args);
        });
      }
    }

    const WindowManager = g.__ptE2eRequire!("src/helpers/windowManager.js");
    const proto = WindowManager.prototype;
    const original = proto._refreshHoverInteractivity;
    proto._refreshHoverInteractivity = function (this: unknown, reason: string) {
      counters.probe[reason] = (counters.probe[reason] || 0) + 1;
      return original.call(this, reason);
    };
  });
}

/** Count animation frames and layout reads in the overlay, from first paint. */
async function instrumentOverlay(overlay: Page): Promise<void> {
  await overlay.addInitScript(() => {
    const w = window as unknown as { __ptMeasure: { frames: number; rectReads: number } };
    w.__ptMeasure = { frames: 0, rectReads: 0 };
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) =>
      raf((time) => {
        w.__ptMeasure.frames += 1;
        callback(time);
      });
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      w.__ptMeasure.rectReads += 1;
      return rect.call(this);
    };
  });
  await overlay.reload();
  await expect(overlay.getByRole("button", { name: "Dictation overlay" })).toBeVisible();
}

/** CPU seconds of the app's own processes that Electron does not list. */
function childProcessCpu(rootPid: number, electronPids: Set<number>) {
  const json = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime | ConvertTo-Json -Compress",
    ],
    { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 }
  );
  const rows = JSON.parse(json) as Array<{
    ProcessId: number;
    ParentProcessId: number;
    Name: string;
    KernelModeTime: number;
    UserModeTime: number;
  }>;
  const byParent = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = byParent.get(row.ParentProcessId) ?? [];
    list.push(row);
    byParent.set(row.ParentProcessId, list);
  }
  const out: { pid: number; name: string; cpuS: number }[] = [];
  const walk = (pid: number) => {
    for (const child of byParent.get(pid) ?? []) {
      if (!electronPids.has(child.ProcessId)) {
        out.push({
          pid: child.ProcessId,
          name: child.Name,
          cpuS: (Number(child.KernelModeTime) + Number(child.UserModeTime)) / 1e7,
        });
      }
      walk(child.ProcessId);
    }
  };
  walk(rootPid);
  return out;
}

async function snapshot(app: ElectronApplication, overlay: Page | null, panel: Page) {
  const main = await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    const roles = new Map<number, string>();
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      const url = win.webContents.getURL();
      const role = url.includes("panel=true")
        ? "panel"
        : url.includes("index.html")
          ? "overlay"
          : "window";
      roles.set(win.webContents.getOSProcessId(), role);
    }
    const g = globalThis as unknown as MeasureGlobals;
    return {
      pid: process.pid,
      at: Date.now(),
      procs: electronApp.getAppMetrics().map((m) => ({
        pid: m.pid,
        type: m.type,
        role:
          roles.get(m.pid) ??
          (m.type === "Browser" ? "main" : m.type === "GPU" ? "gpu" : m.type.toLowerCase()),
        cpuS: m.cpu.cumulativeCPUUsage ?? NaN,
      })),
      ipc: { ...(g.__ptMeasure?.ipc ?? {}) },
      probe: { ...(g.__ptMeasure?.probe ?? {}) },
    };
  });
  const overlayCounters = overlay
    ? await overlay.evaluate(
        () =>
          (window as unknown as { __ptMeasure?: { frames: number; rectReads: number } })
            .__ptMeasure ?? null
      )
    : null;
  const panelVisibility = await panel.evaluate(() => document.visibilityState);
  const children = childProcessCpu(main.pid, new Set(main.procs.map((p) => p.pid)));
  return {
    at: main.at,
    procs: main.procs,
    children,
    ipc: main.ipc,
    probe: main.probe,
    overlay: overlayCounters ? { ...overlayCounters } : null,
    panelVisibility,
  } satisfies Snapshot;
}

function diffCounts(after: Record<string, number>, before: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(after)) {
    const delta = value - (before[key] || 0);
    if (delta) out[key] = delta;
  }
  return out;
}

function summarise(name: string, start: Snapshot, end: Snapshot) {
  const seconds = (end.at - start.at) / 1000;
  const cpuMsByRole: Record<string, number> = {};
  const startCpu = new Map(start.procs.map((p) => [p.pid, p.cpuS]));
  for (const proc of end.procs) {
    const delta = proc.cpuS - (startCpu.get(proc.pid) ?? 0);
    cpuMsByRole[proc.role] = (cpuMsByRole[proc.role] || 0) + delta * 1000;
  }
  const startChildren = new Map(start.children.map((c) => [c.pid, c.cpuS]));
  for (const child of end.children) {
    const key = `child:${child.name}`;
    const delta = child.cpuS - (startChildren.get(child.pid) ?? 0);
    cpuMsByRole[key] = (cpuMsByRole[key] || 0) + delta * 1000;
  }
  for (const key of Object.keys(cpuMsByRole)) {
    cpuMsByRole[key] = Math.round(cpuMsByRole[key]);
  }
  const totalMs = Object.values(cpuMsByRole).reduce((sum, ms) => sum + ms, 0);
  return {
    phase: name,
    seconds: Math.round(seconds * 10) / 10,
    cpuMsTotal: totalMs,
    cpuPercentOfOneCore: Math.round((totalMs / (seconds * 1000)) * 10000) / 100,
    cpuMsByRole,
    ipc: diffCounts(end.ipc, start.ipc),
    probe: diffCounts(end.probe, start.probe),
    overlayFrames: end.overlay && start.overlay ? end.overlay.frames - start.overlay.frames : null,
    overlayRectReads:
      end.overlay && start.overlay ? end.overlay.rectReads - start.overlay.rectReads : null,
    panelVisibility: end.panelVisibility,
  };
}

/** Idle and total CPU time of the whole machine, all cores, in ms. */
function machineCpu() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

async function measure(
  name: string,
  seconds: number,
  app: ElectronApplication,
  overlay: Page | null,
  panel: Page
) {
  const start = await snapshot(app, overlay, panel);
  const pcBefore = machineCpu();
  // One plain wait: no polling, screenshots or evaluates inside the window.
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  const pcAfter = machineCpu();
  const end = await snapshot(app, overlay, panel);
  const result = {
    ...summarise(name, start, end),
    // How busy the whole PC was meanwhile, all cores, for judging the noise.
    pcBusyPercent:
      Math.round((1 - (pcAfter.idle - pcBefore.idle) / (pcAfter.total - pcBefore.total)) * 1000) /
      10,
  };
  console.log(`[measure] ${JSON.stringify(result)}`);
  return result;
}

const setPanelState = (app: ElectronApplication, state: "hide" | "minimize" | "show") =>
  app.evaluate(({ BrowserWindow }, next) => {
    const panel = BrowserWindow.getAllWindows().find(
      (w) => !w.isDestroyed() && w.webContents.getURL().includes("panel=true")
    );
    if (!panel) throw new Error("no control panel window");
    if (next === "hide") panel.hide();
    else if (next === "minimize") panel.minimize();
    else panel.showInactive();
  }, state);

const setOverlayMode = (app: ElectronApplication, mode: "shown" | "snoozed") =>
  app.evaluate((_electron, next) => {
    const g = globalThis as unknown as MeasureGlobals & {
      __ptE2eLive?: Record<string, any>;
    };
    const windowManager = g.__ptE2eLive?.windowManager;
    if (!windowManager) throw new Error("window manager not caught yet");
    if (next === "snoozed") windowManager.snoozeOverlay(60 * 60 * 1000);
    else windowManager.setOverlayMode("shown");
  }, mode);

test("measure the app's cost idle and while recording", async ({
  electronApp,
  overlayWindow,
  controlPanel,
}) => {
  const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const electronVersion = await electronApp.evaluate(() => process.versions.electron);

  // The fixture traces with screenshots, so Playwright copies and encodes every
  // frame the overlay presents. While recording that added about 12% of a core
  // to the main process alone. A trace without screenshots keeps the fixture's
  // teardown working and leaves only the app's own cost.
  await electronApp.context().tracing.stop();
  await electronApp.context().tracing.start({ screenshots: false, snapshots: false });

  await installCounters(electronApp);
  // Catch the live window manager on the probe it runs anyway.
  await electronApp.evaluate(() => {
    const g = globalThis as unknown as MeasureGlobals & { __ptE2eLive: Record<string, any> };
    const proto = g.__ptE2eRequire!("src/helpers/windowManager.js").prototype;
    const original = proto.getOverlayState;
    proto.getOverlayState = function (this: unknown, ...args: unknown[]) {
      g.__ptE2eLive.windowManager = this;
      return original.apply(this, args);
    };
  });

  // The Dashboard polls the GPU engine only for local Whisper users.
  await controlPanel.evaluate(() => {
    localStorage.setItem("useLocalWhisper", "true");
    localStorage.setItem("localTranscriptionProvider", "whisper");
  });
  await controlPanel.reload();
  await controlPanel.waitForLoadState("domcontentloaded");

  await overlayWindow.evaluate(() => {
    localStorage.setItem("autoPaste", "false");
    localStorage.setItem("copyToClipboard", "false");
    localStorage.setItem("audioFeedback", "false");
    localStorage.setItem("useReasoningModel", "false");
    localStorage.setItem("musicDuckingMode", "duck");
  });
  await instrumentOverlay(overlayWindow);

  await overlayWindow.evaluate(() =>
    (window as unknown as { electronAPI: any }).electronAPI.getOverlayState()
  );
  await expect
    .poll(() =>
      electronApp.evaluate(
        () => !!(globalThis as unknown as { __ptE2eLive?: any }).__ptE2eLive?.windowManager
      )
    )
    .toBe(true);

  await setPanelState(electronApp, "hide");
  // Let startup work (model checks, first polls) settle first.
  await new Promise((resolve) => setTimeout(resolve, 10_000));

  const results = [];
  results.push(
    await measure(
      "idle, overlay shown, panel hidden",
      IDLE_S,
      electronApp,
      overlayWindow,
      controlPanel
    )
  );

  await setOverlayMode(electronApp, "snoozed");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  results.push(
    await measure(
      "idle, overlay snoozed, panel hidden",
      IDLE_S,
      electronApp,
      overlayWindow,
      controlPanel
    )
  );

  if (process.env.PT_MEASURE_LONG === "1") {
    await new Promise((resolve) => setTimeout(resolve, 6 * 60_000));
    results.push(
      await measure(
        "idle, overlay snoozed, panel hidden 6+ min",
        IDLE_S,
        electronApp,
        overlayWindow,
        controlPanel
      )
    );
  }

  await setOverlayMode(electronApp, "shown");
  await setPanelState(electronApp, "minimize");
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  results.push(
    await measure(
      "idle, overlay shown, panel minimised",
      IDLE_S / 2,
      electronApp,
      overlayWindow,
      controlPanel
    )
  );
  await setPanelState(electronApp, "hide");

  await toggleDictation(electronApp);
  await expect(overlayWindow.locator('div[style*="scaleY("]')).toHaveCount(5);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  results.push(
    await measure(
      "recording, overlay shown, panel hidden",
      RECORD_S,
      electronApp,
      overlayWindow,
      controlPanel
    )
  );
  await overlayWindow.keyboard.press("Escape");
  await expect(overlayWindow.locator('div[style*="scaleY("]')).toHaveCount(0);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `always-on-cost-${LABEL}-${commit}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({ commit, electronVersion, takenAt: new Date().toISOString(), results }, null, 2)
  );
  console.log(`[measure] commit ${commit}, Electron ${electronVersion}, written to ${file}`);
});
