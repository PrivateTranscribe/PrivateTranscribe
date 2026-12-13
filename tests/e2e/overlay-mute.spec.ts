import path from "node:path";
import { expect, test } from "./fixtures/electron-app";
import {
  configureLocalWhisperDictation,
  installAppRequire,
  recordingHalo,
} from "./fixtures/app-drive";

test.skip(process.platform !== "win32", "Windows overlay menu shortcuts");
test.use({ fakeAudioCaptureFile: path.resolve("tests/fixtures/dictation/banana.wav") });

test("clicking the overlay during a call holds Ctrl+M without minimizing it", async ({
  electronApp,
  overlayWindow,
}) => {
  await installAppRequire(electronApp);
  await configureLocalWhisperDictation(overlayWindow, {
    onboardingCompleted: "true",
    autoPaste: "false",
    muteVoiceCallOnRecord: "true",
    voiceCallMuteKey: "CommandOrControl+M",
  });
  const native = await electronApp.browserWindow(overlayWindow);
  const probe = await native.evaluateHandle((win: Electron.BrowserWindow) => {
    const { __ptE2eRequire: load } = globalThis as unknown as {
      __ptE2eRequire: (path: string) => any;
    };
    const watcher = load("src/helpers/micWatcher.js");
    watcher.whenFirstReading = async () => true;
    watcher.getActiveApps = () => ["Discord"];

    // Count events because the recovery on recording start can restore the
    // window before an isMinimized() check would catch it.
    const result = { key: "", focused: false, minimized: 0, inputs: [] as string[] };
    win.on("minimize", () => result.minimized++);
    win.webContents.on("before-input-event", (_event, input) => {
      if (input.control && input.key.toLowerCase() === "m") result.inputs.push(input.type);
    });

    // Reproduce the focus left by a real click. Send input only to the
    // overlay, never through the system keyboard or a real call.
    const muter = load("src/helpers/voiceMuter.js");
    muter.hold = async (key: string) => {
      result.key = key;
      win.webContents.focus();
      result.focused = win.isFocused();
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "M", modifiers: ["control"] });
      return true;
    };
    muter.release = async () => {
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "M", modifiers: ["control"] });
      return true;
    };
    return result;
  });

  await overlayWindow.getByRole("button", { name: "Dictation overlay" }).click();
  await expect(recordingHalo(overlayWindow)).toHaveCount(1);
  await expect
    .poll(() => probe.jsonValue())
    .toMatchObject({
      key: "CommandOrControl+M",
      focused: true,
      inputs: ["keyDown"],
    });
  await overlayWindow.keyboard.press("Escape");
  await expect(recordingHalo(overlayWindow)).toHaveCount(0);
  await expect.poll(() => probe.jsonValue()).toMatchObject({ inputs: ["keyDown", "keyUp"] });
  expect((await probe.jsonValue()).minimized).toBe(0);
});
