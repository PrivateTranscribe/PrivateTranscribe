import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, type ElectronApplication, type Page } from "@playwright/test";
import { catchInstance, type DriveGlobals } from "./app-drive";

/** What the Calls page calls the stand-in app. */
export const FAKE_CALL_NAME = "Example Meeting";

export interface FakeCall {
  /** Closes the app, the way a user closes Discord. */
  close: () => void;
}

/**
 * Reloads the Control Panel with one voice app to pick, which "says" a WAV file
 * up to `endMs` once a call is being written down, and then keeps quiet.
 *
 * Nothing is played on this PC. The developer hears even an almost silent voice
 * on a headset, and the real list of apps would offer the developer's own
 * private call. `catchInstance` leaves the manager under the key "calls".
 */
export async function startFakeCallApp(
  app: ElectronApplication,
  controlPanel: Page,
  { wav, endMs }: { wav: string; endMs: number }
): Promise<FakeCall> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-fake-call-"));
  const closedFile = path.join(dir, "closed");
  await catchInstance(app, {
    key: "calls",
    modulePath: "src/helpers/callManager.js",
    exportName: "CallManager",
    method: "getState",
  });
  await controlPanel.reload();
  const caught = () =>
    app.evaluate(() => Boolean((globalThis as unknown as DriveGlobals).__ptE2eLive!.calls));
  await expect.poll(caught).toBe(true);

  await app.evaluate(
    (_electron, { node, args, label }) => {
      const g = globalThis as unknown as DriveGlobals;
      const { calls } = g.__ptE2eLive!;
      const { AppAudioCapture } = g.__ptE2eRequire!("src/helpers/appAudioCapture.js");
      const { spawn } = process.getBuiltinModule("node:child_process");
      const meeting = { pid: 1, processes: [], id: null, label, browser: false, likely: false };
      calls._listApps = async () => [meeting];
      calls._createAppAudio = () =>
        new AppAudioCapture({
          resolveExecutable: () => node,
          spawn: (_helper: string, _args: string[], options: object) => spawn(node, args, options),
        });
    },
    {
      node: process.execPath,
      args: [path.join(__dirname, "fake-app-audio.cjs"), wav, String(endMs), closedFile],
      label: FAKE_CALL_NAME,
    }
  );
  return { close: () => fs.writeFileSync(closedFile, "") };
}
