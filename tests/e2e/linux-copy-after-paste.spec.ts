import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  configureLocalWhisperDictation,
  recordingHalo,
  toggleDictation,
} from "./fixtures/app-drive";
import { expect, test as base } from "./fixtures/electron-app";
import { startStubServer } from "./fixtures/local-stub-server";

/**
 * With "Copy to clipboard" on, a dictation on Linux stays on the clipboard
 * (#225). The paste borrows the clipboard and the primary selection, and used
 * to put the old clipboard back over the copy about a second later.
 *
 * Both selections are the real ones of the X server. xclip plays the apps the
 * user copied and selected in, and reads what is there afterwards. The one
 * stand-in is xdotool: it presses no key, and reads both selections as the app
 * the paste goes to would. The text comes from a stand-in engine on this PC.
 */
const test = base.extend<{ target: string }>({
  target: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-paste-target-"));
    const script = `#!/bin/sh
case "$*" in *shift+Insert*) ;; *) exit 1 ;; esac
xclip -o -selection clipboard > "${dir}/clipboard"
xclip -o -selection primary > "${dir}/primary"
`;
    fs.writeFileSync(path.join(dir, "xdotool"), script, { mode: 0o755 });
    await use(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  },
  // An X11 session, also when the suite runs from a Wayland one.
  appEnv: async ({ target }, use) =>
    use({
      PATH: `${target}:${process.env.PATH}`,
      XDG_SESSION_TYPE: "x11",
      WAYLAND_DISPLAY: "",
    }),
  fakeAudioCaptureFile: path.resolve(__dirname, "..", "fixtures", "dictation", "banana.wav"),
});

test.skip(process.platform !== "linux", "Windows restores the clipboard before the paste ends");

const DICTATED = "Send the report before noon.";
const COPIED = "Copied earlier in another app.";
const SELECTED = "Selected in a third app.";

const hasXclip = spawnSync("sh", ["-c", "command -v xclip"]).status === 0;
const owners: ChildProcess[] = [];

/** Another app takes a selection, and holds it until something else does. */
function own(selection: "clipboard" | "primary", text: string) {
  const owner = spawn("xclip", ["-selection", selection, "-quiet", "-in"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  owner.stdin!.end(text);
  owners.push(owner);
}

/** What another app would get from a selection now. Empty while nobody holds it. */
const held = (selection: "clipboard" | "primary") =>
  spawnSync("xclip", ["-o", "-selection", selection, "-target", "UTF8_STRING"], {
    encoding: "utf8",
    timeout: 5000,
  }).stdout;

test.afterEach(() => owners.splice(0).forEach((owner) => owner.kill()));

for (const { copy, clipboardAfter } of [
  { copy: true, clipboardAfter: DICTATED },
  { copy: false, clipboardAfter: COPIED },
]) {
  test(`"Copy to clipboard" ${copy ? "on: the dictation stays" : "off: the old clipboard comes back"}`, async ({
    electronApp,
    overlayWindow,
    target,
  }) => {
    // CI installs xclip, so a missing one there is a broken job, not a skip.
    test.skip(!hasXclip && !process.env.CI, "needs xclip to hold and read the selections");
    expect(hasXclip, "xclip must be installed").toBe(true);

    const engine = await startStubServer((_request, reply) => reply.json({ text: DICTATED }));
    try {
      await configureLocalWhisperDictation(overlayWindow, {
        useLocalWhisper: "false",
        cloudTranscriptionProvider: "custom",
        cloudTranscriptionBaseUrl: `${engine.url}/v1`,
        copyToClipboard: String(copy),
      });
      own("clipboard", COPIED);
      own("primary", SELECTED);
      await expect.poll(() => [held("clipboard"), held("primary")]).toEqual([COPIED, SELECTED]);

      await toggleDictation(electronApp);
      await expect(recordingHalo(overlayWindow)).toHaveCount(1, { timeout: 30_000 });
      await overlayWindow.waitForTimeout(2000);
      await toggleDictation(electronApp);

      // The app pasted into finds the dictation in both selections.
      const read = (name: string) => {
        const file = path.join(target, name);
        return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
      };
      await expect.poll(() => read("primary"), { timeout: 60_000 }).toBe(DICTATED);
      expect(read("clipboard")).toBe(DICTATED);

      // Longer than the paste waits before it gives the selections back.
      await overlayWindow.waitForTimeout(2000);
      expect(held("clipboard")).toBe(clipboardAfter);
      expect(held("primary")).toBe(SELECTED);
    } finally {
      await engine.close();
    }
  });
}
