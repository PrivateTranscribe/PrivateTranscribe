/**
 * Source-level invariant tests for overlay always-on-top / topmost behaviour.
 *
 * These tests read the production source files as text and assert that key
 * safety invariants are present.  They run without Electron, so no mocking
 * of BrowserWindow is needed.
 */
import { describe, expect, test } from "vitest";
import fs from "node:fs";
import path from "node:path";

function readHelper(name: string): string {
  return fs.readFileSync(path.resolve(__dirname, "../../../src/helpers", name), "utf8");
}

const windowConfig = readHelper("windowConfig.js");
const windowManager = readHelper("windowManager.js");

// ─── windowConfig.js invariants ──────────────────────────────────────────────

describe("windowConfig.js — setupAlwaysOnTop", () => {
  test("macOS uses floating level with z-order hint", () => {
    expect(windowConfig).toContain('setAlwaysOnTop(true, "floating", 1)');
  });

  test("macOS enables visibleOnAllWorkspaces with fullscreen support", () => {
    expect(windowConfig).toContain("visibleOnFullScreen: true");
  });

  test("Windows uses floating level to avoid fullscreen game compositor churn", () => {
    expect(windowConfig).toContain('aboveTaskbar ? "screen-saver" : "floating"');
    expect(windowConfig).toContain("reported with Minecraft/Tekkit");
  });

  test("Windows taskbar snap uses screen-saver level near the taskbar", () => {
    expect(windowConfig).toContain("aboveTaskbar = false");
    expect(windowConfig).toContain('aboveTaskbar ? "screen-saver" : "floating"');
    expect(windowConfig).toContain("window.moveTop()");
    expect(windowConfig).toContain("taskbar can reassert");
    expect(windowManager).toContain("aboveTaskbar: this.overlaySnapToTaskbar");
  });

  test("Windows overlay is hidden from taskbar but focusable for clicks and drag", () => {
    expect(windowConfig).toContain('skipTaskbar: process.platform === "win32"');
    expect(windowConfig).toContain('return { type: "normal", focusable: true };');
  });

  test("Linux uses screen-saver level (highest X11 hint available)", () => {
    expect(windowConfig).toContain('setAlwaysOnTop(true, "screen-saver")');
  });

  test("Linux path calls moveTop() unconditionally to refresh Z-order", () => {
    // The linux branch must contain an unconditional moveTop() inside the else block.
    // We check that moveTop appears after the screen-saver setAlwaysOnTop line.
    const ssIdx = windowConfig.indexOf('"screen-saver"');
    const moveTopAfterSs = windowConfig.indexOf("moveTop()", ssIdx);
    expect(ssIdx).toBeGreaterThan(-1);
    expect(moveTopAfterSs).toBeGreaterThan(ssIdx);
  });

  test("main window config has alwaysOnTop: true at creation", () => {
    expect(windowConfig).toContain("alwaysOnTop: true");
  });

  test("control panel config has alwaysOnTop: false", () => {
    expect(windowConfig).toContain("alwaysOnTop: false");
  });
});

// ─── windowManager.js invariants ─────────────────────────────────────────────

describe("windowManager.js — blur repair", () => {
  test("blur handler does NOT bail out on linux (guard is darwin-only)", () => {
    // The guard must be darwin, not a win32 exclusion.
    // Old pattern: if (process.platform !== "win32") return  — would skip Linux.
    // New pattern: if (process.platform === "darwin") return  — includes Linux.
    const blurIdx = windowManager.indexOf('"blur"');
    expect(blurIdx).toBeGreaterThan(-1);
    const blurBlock = windowManager.slice(blurIdx, blurIdx + 1200);
    expect(blurBlock).not.toContain('platform !== "win32"');
    expect(blurBlock).toContain('platform === "darwin"');
  });

  test("blur handler re-applies always-on-top after debounce on non-darwin", () => {
    // The blur callback must contain a setTimeout that calls enforceMainWindowOnTop.
    const blurIdx = windowManager.indexOf('"blur"');
    expect(blurIdx).toBeGreaterThan(-1);

    const afterBlur = windowManager.slice(blurIdx);
    expect(afterBlur).toContain("setTimeout");
    expect(afterBlur.slice(0, afterBlur.indexOf("setTimeout") + 500)).toContain(
      "enforceMainWindowOnTop"
    );
  });

  test("blur handler logs XDG_CURRENT_DESKTOP on Linux for diagnostics", () => {
    expect(windowManager).toContain("XDG_CURRENT_DESKTOP");
  });

  test("blur handler logs XDG_SESSION_TYPE on Linux for diagnostics", () => {
    expect(windowManager).toContain("XDG_SESSION_TYPE");
  });

  test("enforceMainWindowOnTop delegates to WindowPositionUtil.setupAlwaysOnTop", () => {
    expect(windowManager).toContain("WindowPositionUtil.setupAlwaysOnTop");
    expect(windowManager).toContain("aboveTaskbar: this.overlaySnapToTaskbar");
  });

  test("turning taskbar snap off reclamps before downgrading z-order", () => {
    const idx = windowManager.indexOf("setOverlaySnapToTaskbar");
    expect(idx).toBeGreaterThan(-1);
    const block = windowManager.slice(idx, idx + 900);
    const disabledClampIdx = block.indexOf('this._reclampOverlayPosition("taskbar-snap-disabled")');
    const enforceIdx = block.indexOf("this.enforceMainWindowOnTop()");
    expect(disabledClampIdx).toBeGreaterThan(-1);
    expect(enforceIdx).toBeGreaterThan(disabledClampIdx);
  });

  test("windows skips topmost re-apply while overlay is explicitly suspended", () => {
    expect(windowManager).toContain("isMainWindowOverlaySuspended");
    expect(windowManager).toContain('platform === "win32" && this.isMainWindowOverlaySuspended');
    expect(windowManager).toContain("return;");
  });

  test("always-on-top is re-enforced on show, focus, and restore events", () => {
    expect(windowManager).toContain('"show"');
    expect(windowManager).toContain('"focus"');
    expect(windowManager).toContain('"restore"');
    // Each should call enforceMainWindowOnTop
    const showCount = (windowManager.match(/enforceMainWindowOnTop/g) || []).length;
    expect(showCount).toBeGreaterThanOrEqual(4); // ready-to-show, show, focus, restore, + enforceMainWindowOnTop def
  });
});

describe("windowManager.js — overlay show/hide lifecycle", () => {
  test("hideDictationPanel hides the overlay; close() is present for overlay-disabled mode", () => {
    expect(windowManager).toContain("suspendMainWindowOverlay()");
    expect(windowManager).toContain("this.mainWindow.hide()");
    // close() is used when overlayDisabled is true to destroy the window
    expect(windowManager).toContain("this.mainWindow.close()");
    expect(windowManager).not.toContain("this.mainWindow.minimize()");
  });

  test("showDictationPanel resumes and shows the overlay", () => {
    expect(windowManager).toContain("resumeMainWindowOverlay()");
    expect(windowManager).toContain("showInactive");
    expect(windowManager).toContain("this.mainWindow.moveTop()");
  });
});

// ─── Diagnosis note (documented as a test for CI visibility) ─────────────────

describe("Unity desktop — known constraints (documentation)", () => {
  test("source documents X11/Unity fullscreen occlusion limitation", () => {
    expect(windowConfig).toContain("fullscreen");
    // The comment about Unity constraints must be present in the Linux branch.
    expect(windowConfig).toContain("Unity");
  });

  test("source documents Wayland limitation for topmost", () => {
    expect(windowConfig).toContain("Wayland");
  });

  test("source documents blur-based mitigation for Linux", () => {
    // windowManager blur handler comment should mention Unity or Linux
    expect(windowManager).toContain("Unity");
  });
});
