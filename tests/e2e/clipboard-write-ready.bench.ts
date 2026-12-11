import { expect, test } from "./fixtures/electron-app";
import { installAppRequire } from "./fixtures/app-drive";

/**
 * Is the text on the system clipboard the moment the app's clipboard write
 * resolves? The 30 ms floor before Ctrl+V (#150) counts from that moment, so
 * it rests on this.
 *
 * A separate process, started and ready before the write, reads the clipboard
 * as soon as the main process tells it the write resolved. The user's
 * clipboard is saved first and put back after every attempt, on every path.
 *
 * This writes the real clipboard, so it runs only when asked and only while
 * nobody uses the PC:
 *   PT_CLIPBOARD_READY_CHECK=1 npx playwright test -c playwright-bench.config.ts \
 *     tests/e2e/clipboard-write-ready.bench.ts
 */

const ATTEMPTS = 20;

test.skip(
  process.platform !== "win32" || process.env.PT_CLIPBOARD_READY_CHECK !== "1",
  "writes the real clipboard; set PT_CLIPBOARD_READY_CHECK=1 in a quiet slot"
);

test("the clipboard holds the text when the write resolves", async ({ electronApp }) => {
  test.setTimeout(120_000);
  await installAppRequire(electronApp);

  const results = await electronApp.evaluate(async ({ clipboard, ClipboardItem }, attempts) => {
    const appRequire = (globalThis as any).__ptE2eRequire as (p: string) => any;
    const { snapshotClipboard, restoreClipboard } = appRequire("src/helpers/clipboardSnapshot.js");
    const { spawn } = (process as any).mainModule.require("node:child_process");
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "[Console]::Out.WriteLine('ready')",
      "$null = [Console]::In.ReadLine()",
      "$t = [Windows.Forms.Clipboard]::GetText()",
      "[Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)))",
    ].join("; ");

    const readOnSignal = () =>
      new Promise<{ signal: () => void; result: Promise<string> }>((resolveReady, reject) => {
        const reader = spawn("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
          windowsHide: true,
        });
        let out = "";
        let ready = false;
        const result = new Promise<string>((resolveResult) => {
          reader.on("close", () => {
            const lines = out.trim().split(/\r?\n/);
            resolveResult(Buffer.from(lines[lines.length - 1] || "", "base64").toString("utf8"));
          });
        });
        reader.on("error", reject);
        reader.stdout.on("data", (data: Buffer) => {
          out += data.toString();
          if (!ready && out.includes("ready")) {
            ready = true;
            resolveReady({ signal: () => reader.stdin.end("go\n"), result });
          }
        });
        setTimeout(() => {
          if (!ready) {
            reader.kill();
            reject(new Error("clipboard reader did not start"));
          }
        }, 20_000);
      });

    const saved = await snapshotClipboard(clipboard);
    const outcomes: Array<{ expected: string; read: string }> = [];
    try {
      for (let attempt = 0; attempt < attempts; attempt++) {
        const expected = `Klippebord ${attempt} æøå 🎙️ ${Date.now()}`;
        const reader = await readOnSignal();
        try {
          await clipboard.writeText(expected);
          reader.signal();
          outcomes.push({ expected, read: await reader.result });
        } finally {
          await restoreClipboard(clipboard, ClipboardItem, saved);
        }
      }
    } finally {
      await restoreClipboard(clipboard, ClipboardItem, saved);
    }
    return outcomes;
  }, ATTEMPTS);

  const late = results.filter((outcome) => outcome.read !== outcome.expected);
  test.info().annotations.push({
    type: "clipboard-ready",
    description: `${results.length - late.length} of ${results.length} reads found the text`,
  });
  expect(late).toEqual([]);
});
