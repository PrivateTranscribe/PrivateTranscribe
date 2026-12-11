import { expect, test } from "./fixtures/electron-app";
import { installAppRequire } from "./fixtures/app-drive";

/**
 * Is the clipboard free and holding the text the moment the app's clipboard
 * write resolves? The 30 ms floor before Ctrl+V (#150) counts from that
 * moment, so it rests on this.
 *
 * A separate process, started and ready before the write, makes one
 * OpenClipboard attempt as soon as the main process tells it the write
 * resolved. No retry: Windows Forms' GetText() retries for about a second,
 * which would prove "readable within a second" rather than "free at resolve".
 * The time from resolve to the reader's answer is recorded as an upper bound
 * on how late it looked.
 *
 * The user's clipboard is saved first and put back after every attempt, on
 * every path, emptied again when it was empty. A reader that hangs is killed,
 * so the restore always runs.
 *
 * This writes the real clipboard, so it runs only when asked and only while
 * nobody uses the PC:
 *   PT_CLIPBOARD_READY_CHECK=1 npx playwright test -c playwright-bench.config.ts \
 *     tests/e2e/clipboard-write-ready.bench.ts
 */

const ATTEMPTS = 20;
const READ_TIMEOUT_MS = 5_000;

const READER_SCRIPT = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PtClipboardOnce {
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);
  public static string Read() {
    if (!OpenClipboard(IntPtr.Zero)) return null;
    try {
      IntPtr handle = GetClipboardData(13);
      if (handle == IntPtr.Zero) return "";
      IntPtr text = GlobalLock(handle);
      if (text == IntPtr.Zero) return "";
      try { return Marshal.PtrToStringUni(text); } finally { GlobalUnlock(handle); }
    } finally { CloseClipboard(); }
  }
}
'@
[Console]::Out.WriteLine('ready')
$null = [Console]::In.ReadLine()
$t = [PtClipboardOnce]::Read()
if ($t -eq $null) { [Console]::Out.WriteLine('busy') }
else { [Console]::Out.WriteLine('text:' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))) }
`;

type Outcome = { expected: string; kind: "held" | "busy" | "other" | "timeout"; lookedMs: number };

test.skip(
  process.platform !== "win32" || process.env.PT_CLIPBOARD_READY_CHECK !== "1",
  "writes the real clipboard; set PT_CLIPBOARD_READY_CHECK=1 in a quiet slot"
);

test("the clipboard is free and holds the text when the write resolves", async ({
  electronApp,
}) => {
  test.setTimeout(180_000);
  await installAppRequire(electronApp);

  const results: Outcome[] = await electronApp.evaluate(
    async ({ clipboard, ClipboardItem }, { attempts, script, readTimeoutMs }) => {
      const appRequire = (globalThis as any).__ptE2eRequire as (p: string) => any;
      const { snapshotClipboard, restoreClipboard } = appRequire(
        "src/helpers/clipboardSnapshot.js"
      );
      const { spawn } = (process as any).mainModule.require("node:child_process");
      const encoded = Buffer.from(script, "utf16le").toString("base64");

      const readOnSignal = () =>
        new Promise<{ signal: () => void; result: Promise<string> }>((resolveReady, reject) => {
          const reader = spawn(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded],
            { windowsHide: true }
          );
          let out = "";
          let ready = false;
          const result = new Promise<string>((resolveResult) => {
            let readTimer: ReturnType<typeof setTimeout> | null = null;
            reader.on("close", () => {
              if (readTimer) clearTimeout(readTimer);
              const lines = out.trim().split(/\r?\n/);
              resolveResult(lines[lines.length - 1] || "");
            });
            const signal = () => {
              readTimer = setTimeout(() => {
                out += "\ntimeout";
                reader.kill();
              }, readTimeoutMs);
              reader.stdin.end("go\n");
            };
            reader.stdout.on("data", (data: Buffer) => {
              out += data.toString();
              if (!ready && out.includes("ready")) {
                ready = true;
                clearTimeout(startTimer);
                resolveReady({ signal, result });
              }
            });
          });
          reader.on("error", reject);
          const startTimer = setTimeout(() => {
            if (!ready) {
              reader.kill();
              reject(new Error("clipboard reader did not start"));
            }
          }, 30_000);
        });

      const saved = await snapshotClipboard(clipboard);
      const restore = () =>
        restoreClipboard(clipboard, ClipboardItem, saved, { clearWhenEmpty: true });
      const outcomes: Outcome[] = [];
      try {
        for (let attempt = 0; attempt < attempts; attempt++) {
          const expected = `Klippebord ${attempt} æøå 🎙️ ${Date.now()}`;
          const reader = await readOnSignal();
          try {
            await clipboard.writeText(expected);
            const resolvedAt = performance.now();
            reader.signal();
            const line = await reader.result;
            const lookedMs = Math.round(performance.now() - resolvedAt);
            let kind: Outcome["kind"] = "other";
            if (line === "timeout") kind = "timeout";
            else if (line === "busy") kind = "busy";
            else if (
              line.startsWith("text:") &&
              Buffer.from(line.slice(5), "base64").toString("utf8") === expected
            )
              kind = "held";
            outcomes.push({ expected, kind, lookedMs });
          } finally {
            await restore();
          }
        }
      } finally {
        await restore();
      }
      return outcomes;
    },
    { attempts: ATTEMPTS, script: READER_SCRIPT, readTimeoutMs: READ_TIMEOUT_MS }
  );

  const counts = { held: 0, busy: 0, other: 0, timeout: 0 };
  for (const outcome of results) counts[outcome.kind]++;
  const looked = results.map((outcome) => outcome.lookedMs).sort((a, b) => a - b);
  test.info().annotations.push({
    type: "clipboard-ready",
    description:
      `one OpenClipboard attempt right after the write resolved: ` +
      `${counts.held} of ${results.length} found it free and holding the text, ` +
      `${counts.busy} busy, ${counts.other} other text, ${counts.timeout} timed out; ` +
      `answer within ${looked[Math.floor(looked.length / 2)]} ms median, ` +
      `${looked[looked.length - 1]} ms max of the resolve`,
  });
  expect(results.filter((outcome) => outcome.kind !== "held")).toEqual([]);
});
