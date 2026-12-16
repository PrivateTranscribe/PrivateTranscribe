import os from "node:os";
import path from "node:path";
import { expect, test } from "./fixtures/electron-app";

/**
 * converse-start and converse-permission-auto-answer are reachable from the
 * renderer. Two of their options exist only for the e2e specs: a --settings
 * file, which can carry hooks that run commands, and a standing "allow" for
 * every permission question. In a normal run the app refuses both; the
 * PRIVATETRANSCRIBE_DIAG_ENABLE_CONVERSE_TEST flag, set only by a test run,
 * lets them through. Mock mode spawns no Claude Code, so nothing here spends a
 * prompt.
 */

type Attempt = { ok: true; value: any } | { ok: false; message: string };

async function attempt(
  page: import("@playwright/test").Page,
  call: "converseStart" | "conversePermissionAutoAnswer",
  arg: unknown
): Promise<Attempt> {
  return await page.evaluate(
    async ({ call, arg }) => {
      try {
        return { ok: true, value: await (window as any).electronAPI[call](arg) };
      } catch (error) {
        return { ok: false, message: String((error as Error)?.message || error) };
      }
    },
    { call, arg }
  );
}

test.use({ seedKokoroModel: true });

test.describe("converse test hooks in a normal run", () => {
  test("refuses a settings file, a bad folder and a standing answer", async ({ overlayWindow }) => {
    await overlayWindow.waitForFunction(() => Boolean((window as any).__converseTest), null, {
      timeout: 30_000,
    });

    const withSettings = await attempt(overlayWindow, "converseStart", {
      mock: true,
      // Any absolute path; mock mode never reads it.
      settingsFile: path.join(os.tmpdir(), "pt-e2e-settings.json"),
    });
    expect(withSettings.ok).toBe(false);
    expect((withSettings as any).message).toContain("only accepted in a test run");

    const relativeFolder = await attempt(overlayWindow, "converseStart", {
      mock: true,
      cwd: "projects",
    });
    expect(relativeFolder.ok).toBe(false);
    expect((relativeFolder as any).message).toContain("existing folder");

    const started = await attempt(overlayWindow, "converseStart", { mock: true });
    expect(started.ok, (started as any).message).toBe(true);

    const standingAllow = await attempt(overlayWindow, "conversePermissionAutoAnswer", "allow");
    expect(standingAllow.ok).toBe(false);
    expect((standingAllow as any).message).toContain("only accepted in a test run");

    await overlayWindow.evaluate(async () => await (window as any).electronAPI.converseStop());
  });
});

test.describe("converse test hooks in a test run", () => {
  test.use({ appEnv: { PRIVATETRANSCRIBE_DIAG_ENABLE_CONVERSE_TEST: "1" } });

  test("lets the test-only options through", async ({ overlayWindow }) => {
    await overlayWindow.waitForFunction(() => Boolean((window as any).__converseTest), null, {
      timeout: 30_000,
    });

    const started = await attempt(overlayWindow, "converseStart", {
      mock: true,
      // Any absolute path; mock mode never reads it.
      settingsFile: path.join(os.tmpdir(), "pt-e2e-settings.json"),
    });
    expect(started.ok, (started as any).message).toBe(true);

    // Mock mode has no relay, so the answer is accepted and arms nothing.
    const standingAllow = await attempt(overlayWindow, "conversePermissionAutoAnswer", "allow");
    expect(standingAllow).toEqual({
      ok: true,
      value: { armed: null, reason: "relay-not-active" },
    });

    await overlayWindow.evaluate(async () => await (window as any).electronAPI.converseStop());
  });
});
