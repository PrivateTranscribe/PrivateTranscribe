import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { createPcm16WavBuffer, parseWavPcmInfo } = require("../../../src/helpers/wavPcm");

const SAMPLE_RATE = 16000;
// Loud enough to be written down, too quiet to be heard on a headset.
const PEAK = 230;
const CSC = path.join(
  process.env.WINDIR || "C:\\Windows",
  "Microsoft.NET",
  "Framework64",
  "v4.0.30319",
  "csc.exe"
);

export interface FakeCall {
  pid: number;
  /** Closes the app, the way a user closes Discord. */
  close: () => Promise<void>;
}

/**
 * Starts a voice app that is not Discord and "says" a WAV file in it, almost
 * silently. `leadMs` of silence first leaves time to start recording, and after
 * the last word the app stays open for `tailMs`.
 */
export async function startFakeCallApp(options: {
  wav: string;
  leadMs: number;
  endMs: number;
  tailMs?: number;
}): Promise<FakeCall> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-fake-call-"));
  const exe = path.join(dir, "pt-fake-call-app.exe");
  const source = path.join(__dirname, "fake-call-app.cs");
  execFileSync(CSC, ["/nologo", "/target:exe", `/out:${exe}`, source], { windowsHide: true });

  const speech = path.join(dir, "speech.wav");
  fs.writeFileSync(speech, quietWav(options));

  const app: ChildProcess = spawn(exe, ["--child", speech], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const exited = new Promise<void>((resolve) => app.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    app.stdout!.once("data", () => resolve());
    app.once("exit", () => reject(new Error("The stand-in voice app closed at once")));
  });

  return {
    pid: app.pid!,
    async close() {
      app.stdin!.end();
      await exited;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

function quietWav({ wav, leadMs, endMs, tailMs = 0 }: Parameters<typeof startFakeCallApp>[0]) {
  const file = fs.readFileSync(wav);
  const { sampleRate, channels, dataOffset, dataSize } = parseWavPcmInfo(file);
  if (sampleRate !== SAMPLE_RATE || channels !== 1) throw new Error(`${wav} is not 16 kHz mono`);
  const pcm: Buffer = file.subarray(dataOffset, dataOffset + dataSize);
  const samplesPerMs = SAMPLE_RATE / 1000;
  const said = pcm.subarray(0, endMs * samplesPerMs * 2);
  let loudest = 1;
  for (let i = 0; i < said.length; i += 2)
    loudest = Math.max(loudest, Math.abs(said.readInt16LE(i)));
  const quiet = Buffer.alloc((leadMs + tailMs) * samplesPerMs * 2 + said.length);
  for (let i = 0; i < said.length; i += 2) {
    quiet.writeInt16LE(
      Math.round((said.readInt16LE(i) * PEAK) / loudest),
      leadMs * samplesPerMs * 2 + i
    );
  }
  return createPcm16WavBuffer(quiet, SAMPLE_RATE, 1, 16);
}
