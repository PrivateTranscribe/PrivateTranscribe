import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catchInstance, type DriveGlobals } from "./fixtures/app-drive";
import { expect, test } from "./fixtures/electron-app";

const { resolveAppAudioExecutable } = require("../../src/helpers/appAudioCapture");
const { createPcm16WavBuffer, parseWavPcmInfo } = require("../../src/helpers/wavPcm");

/**
 * A call written down from sound that really plays: the one thing
 * call-transcript.spec.ts leaves out, resources/windows-app-audio.cs.
 *
 * Whoever sits at the PC hears it, so it runs only when asked to, after a change
 * to that file:
 *
 *   PT_E2E_REAL_SOUND=1 npm run test:e2e -- tests/e2e/call-real-sound.spec.ts
 */
const FIXTURES = path.resolve(__dirname, "..", "fixtures");
const SPEECH = path.join(FIXTURES, "multispeaker", "interview");
const CSC = path.join(
  process.env.WINDIR || "C:\\Windows",
  "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
);
const SAMPLE_RATE = 16000;
// Time to press Start before the first word.
const LEAD_S = 12;
const SPEECH_S = 58;
const PEAK = 3000;

test.skip(process.platform !== "win32", "calls are recorded on Windows only");
test.skip(process.env.PT_E2E_REAL_SOUND !== "1", "plays speech aloud; set PT_E2E_REAL_SOUND=1");
test.use({
  experimentalFeatures: true,
  fakeAudioCaptureFile: path.join(FIXTURES, "dictation", "banana.wav"),
  appEnv: { PT_LOG_LEVEL: "debug" },
});

let dir = "";
let voiceApp: ChildProcess | null = null;

test.beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-sound-app-"));
  const source = path.join(__dirname, "fixtures", "sound-app.cs");
  const built = path.join(dir, "ms-teams.exe");
  execFileSync(CSC, ["/nologo", `/out:${built}`, source], { windowsHide: true });
  fs.copyFileSync(built, path.join(dir, "ms-teams_modulehost.exe"));
  fs.copyFileSync(built, path.join(dir, "pt-sound-app.exe"));

  const file = fs.readFileSync(`${SPEECH}.wav`);
  const { dataOffset } = parseWavPcmInfo(file);
  const said = file.subarray(dataOffset, dataOffset + SPEECH_S * SAMPLE_RATE * 2);
  let loudest = 1;
  for (let i = 0; i < said.length; i += 2)
    loudest = Math.max(loudest, Math.abs(said.readInt16LE(i)));
  const quieter = Buffer.alloc(said.length);
  for (let i = 0; i < said.length; i += 2)
    quieter.writeInt16LE(Math.round((said.readInt16LE(i) * PEAK) / loudest), i);
  const silence = (seconds: number) => Buffer.alloc(seconds * SAMPLE_RATE * 2);
  const pcm = Buffer.concat([silence(LEAD_S), quieter, silence(3)]);
  fs.writeFileSync(path.join(dir, "speech.wav"), createPcm16WavBuffer(pcm, SAMPLE_RATE));
});
test.afterEach(async () => {
  if (!voiceApp) return;
  const exited = new Promise((resolve) => voiceApp!.once("exit", resolve));
  voiceApp.stdin!.end();
  if (voiceApp.exitCode === null) await exited;
  voiceApp = null;
});
test.afterAll(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const words = (text: string) => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

for (const { sound, app, child, category, wholeOutput } of [
  // Marked as a call, from a process of another name, the way Teams does it.
  {
    sound: "call sound from Teams' own call process",
    app: "ms-teams",
    child: "ms-teams_modulehost",
    category: 3,
    wholeOutput: true,
  },
  {
    sound: "ordinary sound",
    app: "pt-sound-app",
    child: "pt-sound-app",
    category: 0,
    wholeOutput: false,
  },
]) {
  test(`writes down every sentence of ${sound}`, async ({ electronApp, controlPanel }) => {
    test.setTimeout(240_000);
    // Copying the whole output would copy the developer's own music or call too.
    const running = execFileSync(resolveAppAudioExecutable(), ["--list"], { encoding: "utf8" });
    const playing = JSON.parse(running).filter((other: { playing: boolean }) => other.playing);
    expect(playing, "another app plays sound").toEqual([]);

    await controlPanel.evaluate(() => localStorage.setItem("callLanguage", "en"));
    await catchInstance(electronApp, {
      key: "calls",
      modulePath: "src/helpers/callManager.js",
      exportName: "CallManager",
      method: "getState",
    });
    await controlPanel.reload();
    const caught = () =>
      electronApp.evaluate(() =>
        Boolean((globalThis as unknown as DriveGlobals).__ptE2eLive!.calls)
      );
    await expect.poll(caught).toBe(true);

    const executable = (name: string) => path.join(dir, `${name}.exe`);
    const args = ["--child", executable(child), String(category), path.join(dir, "speech.wav")];
    voiceApp = spawn(executable(app), args, {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
    // The real list without the developer's own apps, so none can be recorded.
    await electronApp.evaluate((_electron, pid) => {
      const { calls } = (globalThis as unknown as DriveGlobals).__ptE2eLive!;
      const listAll = calls._listApps;
      calls._listApps = async () =>
        (await listAll()).filter((other: { pid: number }) => other.pid === pid);
    }, voiceApp.pid!);

    await controlPanel.getByRole("button", { name: "Calls", exact: true }).click();
    const apps = controlPanel.getByRole("combobox", { name: "App the call is in" });
    if (app === "ms-teams") {
      await expect(apps).toHaveText("Microsoft Teams");
    } else {
      await expect(apps).toHaveText("Choose an app");
      await apps.click();
      await controlPanel.getByRole("option").click();
    }
    await controlPanel.getByRole("button", { name: "Start", exact: true }).click();
    const heading = (name: RegExp) => controlPanel.getByRole("heading", { name });
    await expect(heading(/^Writing down the .+ call$/)).toBeVisible();
    const shared = controlPanel.getByText("Windows does not hand over the sound");
    if (wholeOutput) await expect(shared).toBeVisible({ timeout: 25_000 });

    // The stand-in closes after its last word, and that ends the call.
    await expect(heading(/ call, /)).toBeVisible({ timeout: 100_000 });
    if (!wholeOutput) await expect(shared).toBeHidden();
    const theirWords = () =>
      controlPanel.evaluate(async () => {
        const [call] = await window.electronAPI!.callList!();
        const { lines } = (await window.electronAPI!.callGet!(call.id))!;
        if (lines.some(({ text }) => text === null)) return null;
        return lines.flatMap(({ track, text }) => (track === "them" ? [text] : [])).join(" ");
      });
    await expect.poll(theirWords, { timeout: 30_000 }).not.toBeNull();
    const heard = new Set(words((await theirWords())!));

    const { utterances } = JSON.parse(fs.readFileSync(`${SPEECH}.truth.json`, "utf8"));
    const lost = utterances
      .filter((said: { endSample: number }) => said.endSample < SPEECH_S * SAMPLE_RATE)
      .map((said: { text: string }) => said.text)
      .filter((text: string) => {
        // The first word can go while the helper changes over to the whole output.
        const missed = words(text).filter((word) => !heard.has(word));
        return missed.length > words(text).length * 0.3;
      });
    expect(lost).toEqual([]);
  });
}
