import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { expect, test } from "./fixtures/electron-app";
import { installAppRequire } from "./fixtures/app-drive";

/**
 * Pastes for real, through the app's own ClipboardManager.pasteText and the
 * compiled helper, into the windows people dictate into: Notepad, a Chromium
 * textarea, a contenteditable box, Windows Terminal (plain and with Agent
 * Mode's Enter into a line reader) and VS Code. Each must get the text once
 * and whole, æøå and an emoji included.
 *
 * It takes the foreground and the clipboard, so it runs only when asked and
 * only while nobody uses the PC:
 *   PT_REAL_PASTE_TARGETS=1 npx playwright test -c playwright-bench.config.ts \
 *     tests/e2e/real-paste-targets.bench.ts
 *
 * Guards:
 *   - Every external app is a throwaway instance: a temp file in Notepad, a new
 *     Terminal window with a unique title running a line reader (never a
 *     shell), VS Code with its own user-data and extensions folders.
 *   - Right before each paste the foreground window must carry the target's
 *     unique title; otherwise nothing is pasted and the run stops.
 *   - The foreground is asked for with one SetForegroundWindow per try, three
 *     tries ten seconds apart, never forced. A refused target is "not run".
 *   - The user's clipboard is saved once and put back after every target and
 *     at the end, emptied again when it was empty.
 */

test.skip(
  process.platform !== "win32" || process.env.PT_REAL_PASTE_TARGETS !== "1",
  "pastes into real windows; set PT_REAL_PASTE_TARGETS=1 in a quiet slot"
);

test.use({ revealNewWindows: true, tracing: false });

const AGENT_SCRIPT = String.raw`
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class PtDesk {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr p);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  public static IntPtr Find(string part) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate (IntPtr h, IntPtr p) {
      if (IsWindowVisible(h) && Title(h).Contains(part)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
function Read-UiaText([IntPtr]$h) {
  $root = [Windows.Automation.AutomationElement]::FromHandle($h)
  $all = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
  foreach ($el in $all) {
    $tp = $null
    if ($el.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$tp)) {
      return $tp.DocumentRange.GetText(-1)
    }
  }
  return $null
}
function Clear-UiaValue([IntPtr]$h) {
  $root = [Windows.Automation.AutomationElement]::FromHandle($h)
  $all = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
  foreach ($el in $all) {
    $vp = $null
    if ($el.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) {
      $vp.SetValue(''); return 'cleared'
    }
  }
  return 'no value pattern'
}
function Invoke-DontSave() {
  $desk = [Windows.Automation.AutomationElement]::RootElement
  $cond = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, "Don't save")
  $btn = $desk.FindFirst([Windows.Automation.TreeScope]::Descendants, $cond)
  if ($btn -ne $null) { $btn.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke(); return 'dismissed' }
  return 'no dialog'
}
function B64([string]$s) { if ($s -eq $null) { return '-' } return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s)) }
[Console]::Out.WriteLine('ready')
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $p = $line.Split([char]9)
  $arg = if ($p.Length -gt 1) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p[1])) } else { '' }
  $out = '-'
  try {
    switch ($p[0]) {
      'fg' { $out = B64 ([PtDesk]::Title([PtDesk]::GetForegroundWindow())) }
      'find' { $out = if ([PtDesk]::Find($arg) -ne [IntPtr]::Zero) { 'yes' } else { 'no' } }
      'activate' {
        $h = [PtDesk]::Find($arg)
        if ($h -eq [IntPtr]::Zero) { $out = 'missing' }
        else { [void][PtDesk]::SetForegroundWindow($h); Start-Sleep -Milliseconds 300; $out = if ([PtDesk]::GetForegroundWindow() -eq $h) { 'yes' } else { 'no' } }
      }
      'text' { $h = [PtDesk]::Find($arg); $out = if ($h -eq [IntPtr]::Zero) { '-' } else { B64 (Read-UiaText $h) } }
      'clear' { $h = [PtDesk]::Find($arg); $out = if ($h -eq [IntPtr]::Zero) { 'missing' } else { Clear-UiaValue $h } }
      'close' { $h = [PtDesk]::Find($arg); if ($h -ne [IntPtr]::Zero) { [void][PtDesk]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero); $out = 'posted' } else { $out = 'missing' } }
      'dontsave' { $out = Invoke-DontSave }
    }
  } catch { $out = 'error ' + $_.Exception.Message.Replace([char]10, ' ') }
  [Console]::Out.WriteLine($out)
}
`;

type Agent = { ask: (command: string, arg?: string) => Promise<string>; stop: () => void };

function startAgent(): Promise<Agent> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-EncodedCommand",
        Buffer.from(AGENT_SCRIPT, "utf16le").toString("base64"),
      ],
      { windowsHide: true }
    );
    let buffer = "";
    const waiters: Array<(line: string) => void> = [];
    let ready = false;
    child.stdout.on("data", (data: Buffer) => {
      buffer += data.toString();
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!ready) {
          if (line === "ready") {
            ready = true;
            clearTimeout(startTimer);
            resolve({
              ask: (command, arg = "") =>
                new Promise<string>((answer, fail) => {
                  const timer = setTimeout(
                    () => fail(new Error(`agent ${command} timed out`)),
                    15_000
                  );
                  waiters.push((reply) => {
                    clearTimeout(timer);
                    answer(reply);
                  });
                  child.stdin.write(`${command}\t${Buffer.from(arg, "utf8").toString("base64")}\n`);
                }),
              stop: () => child.kill(),
            });
          }
        } else {
          waiters.shift()?.(line);
        }
      }
    });
    child.on("error", reject);
    const startTimer = setTimeout(() => {
      child.kill();
      reject(new Error("desktop agent did not start"));
    }, 60_000);
  });
}

const decode = (value: string) =>
  value === "-" ? null : Buffer.from(value, "base64").toString("utf8");

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, ms: number) {
  const deadline = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    value = await read();
  }
  return value;
}

type Row = {
  target: string;
  outcome: "landed" | "wrong" | "not run";
  detail: string;
  evidence?: string;
  chord?: string;
  isTerminal?: boolean;
  processName?: string;
  targetChanged?: boolean;
  enterSent?: boolean;
  clipboardBack?: boolean;
  fallback?: string;
  helperGateMs?: number;
  error?: string | null;
};

test("a real paste lands once and whole in each target", async ({ electronApp }) => {
  test.setTimeout(15 * 60_000);
  await installAppRequire(electronApp);
  const work = mkdtempSync(path.join(tmpdir(), "pt-real-paste-"));
  const agent = await startAgent();
  const rows: Row[] = [];
  const launched: ChildProcess[] = [];
  let attempt = 0;

  await electronApp.evaluate(async ({ clipboard }) => {
    const g = globalThis as any;
    const ClipboardManager = g.__ptE2eRequire("src/helpers/clipboard.js");
    const { snapshotClipboard } = g.__ptE2eRequire("src/helpers/clipboardSnapshot.js");
    const manager = new ClipboardManager();
    // The helper's own JSON result (evidence, chord, process, timings), which
    // pasteText does not hand back. Never the text: the helper never prints it.
    const spawnHelper = manager._spawnFastPaste.bind(manager);
    manager._spawnFastPaste = (helperPath: string, args: string[]) => {
      const child = spawnHelper(helperPath, args);
      g.__ptHelperOut = "";
      child.stdout.on("data", (d: Buffer) => (g.__ptHelperOut += d.toString()));
      return child;
    };
    g.__ptReal = { manager, saved: await snapshotClipboard(clipboard) };
  });
  const restoreClipboard = () =>
    electronApp.evaluate(async ({ clipboard, ClipboardItem }) => {
      const g = globalThis as any;
      const { restoreClipboard: restore } = g.__ptE2eRequire("src/helpers/clipboardSnapshot.js");
      await restore(clipboard, ClipboardItem, g.__ptReal.saved, { clearWhenEmpty: true });
      const now = await g
        .__ptE2eRequire("src/helpers/clipboardSnapshot.js")
        .snapshotClipboard(clipboard);
      return JSON.stringify(now) === JSON.stringify(g.__ptReal.saved);
    });

  const activate = async (title: string) => {
    for (let tryNo = 0; tryNo < 3; tryNo++) {
      if ((await agent.ask("activate", title)) === "yes") return true;
      await new Promise((r) => setTimeout(r, 10_000));
    }
    return false;
  };

  /** Check the foreground, then paste through the app's own code. */
  const paste = async (title: string, text: string, sendEnter = false) => {
    const fg = decode(await agent.ask("fg")) || "";
    if (!fg.includes(title)) {
      throw new Error(`foreground is not the target (${title}); stopping before any paste`);
    }
    const result = await electronApp.evaluate(
      async (_e, { text, sendEnter }) => {
        const g = globalThis as any;
        let r: any = null;
        let error: string | null = null;
        try {
          r = await g.__ptReal.manager.pasteText(text, { sendEnter });
        } catch (e: any) {
          error = String(e?.message || e).slice(0, 120);
        }
        await new Promise((done) => setTimeout(done, 600));
        let helper: any = {};
        try {
          helper = JSON.parse(
            String(g.__ptHelperOut || "")
              .trim()
              .split(/\r?\n/)
              .pop() || "{}"
          );
        } catch {
          helper = {};
        }
        return {
          ...helper,
          delivered: r?.delivered,
          fallback: r?.fallback,
          enterSent: r?.enterSent ?? helper.enterSent,
          helperGateMs: r?.timings?.helperGateMs,
          error,
        };
      },
      { text, sendEnter }
    );
    return result as any;
  };

  const fill = (row: Row, result: any): Row => ({
    ...row,
    evidence: result?.evidence,
    chord: result?.chord,
    isTerminal: result?.isTerminal,
    processName: result?.processName,
    targetChanged: result?.targetChanged,
    enterSent: result?.enterSent,
    fallback: result?.fallback,
    helperGateMs: result?.helperGateMs,
    error: result?.error,
  });

  const nextText = () => `PT paste check ${++attempt} æøå ÆØÅ 🎙️ ok`;

  try {
    // Chromium textarea and contenteditable: windows of the app itself.
    for (const kind of ["textarea", "contenteditable"] as const) {
      const title = `PT-${kind}-${Date.now()}`;
      const text = nextText();
      const html =
        kind === "textarea"
          ? `<title>${title}</title><textarea autofocus id="f" style="width:96vw;height:90vh"></textarea>`
          : `<title>${title}</title><div contenteditable id="f" style="width:96vw;height:90vh;border:1px solid"></div><script>document.getElementById('f').focus()</script>`;
      await electronApp.evaluate(
        async ({ BrowserWindow, app }, { html, title }) => {
          const g = globalThis as any;
          const w = new BrowserWindow({ width: 640, height: 320, show: true, title });
          await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
          g.__ptRealWindow = w;
          w.show();
          app.focus({ steal: true });
          w.focus();
          await w.webContents.executeJavaScript("document.getElementById('f').focus()");
        },
        { html, title }
      );
      if (!(await activate(title))) {
        rows.push({ target: `Chromium ${kind}`, outcome: "not run", detail: "foreground refused" });
      } else {
        const result = await paste(title, text);
        const read = () =>
          electronApp.evaluate(
            (_e, kind) =>
              (globalThis as any).__ptRealWindow.webContents.executeJavaScript(
                kind === "textarea"
                  ? "document.getElementById('f').value"
                  : "document.getElementById('f').innerText.replace(/\\n$/, '')"
              ),
            kind
          );
        const got = await waitFor(read, (v) => v === text, 3000);
        rows.push(
          fill(
            {
              target: `Chromium ${kind}`,
              outcome: got === text ? "landed" : "wrong",
              detail: got === text ? "" : `read ${JSON.stringify(got).slice(0, 80)}`,
            },
            result
          )
        );
      }
      await electronApp.evaluate(() => (globalThis as any).__ptRealWindow.destroy());
      rows[rows.length - 1].clipboardBack = await restoreClipboard();
    }

    // Notepad: a fresh temp file.
    {
      const name = `pt-paste-${Date.now()}.txt`;
      const file = path.join(work, name);
      writeFileSync(file, "");
      const text = nextText();
      launched.push(spawn("notepad.exe", [file], { detached: false }));
      const appeared = await waitFor(
        () => agent.ask("find", name),
        (v) => v === "yes",
        15_000
      );
      if (appeared !== "yes" || !(await activate(name))) {
        rows.push({
          target: "Notepad",
          outcome: "not run",
          detail: "window or foreground missing",
        });
      } else {
        const result = await paste(name, text);
        const got = await waitFor(
          async () => (decode(await agent.ask("text", name)) || "").replace(/\r$/, ""),
          (v) => v === text,
          3000
        );
        rows.push(
          fill(
            {
              target: "Notepad",
              outcome: got === text ? "landed" : "wrong",
              detail: got === text ? "" : `read ${JSON.stringify(got).slice(0, 80)}`,
            },
            result
          )
        );
        await agent.ask("clear", name);
      }
      await agent.ask("close", name);
      await new Promise((r) => setTimeout(r, 1500));
      await agent.ask("dontsave");
      rows[rows.length - 1].clipboardBack = await restoreClipboard();
    }

    // Windows Terminal: a new window running a line reader, never a shell.
    for (const withEnter of [false, true]) {
      const title = `PT-terminal-${withEnter ? "enter" : "plain"}-${Date.now()}`;
      const out = path.join(work, `${title}.txt`);
      const text = nextText();
      const reader =
        `[Console]::InputEncoding=[Text.Encoding]::UTF8; $l=[Console]::ReadLine(); ` +
        `[IO.File]::WriteAllText('${out}', $l, (New-Object Text.UTF8Encoding $false))`;
      launched.push(
        spawn("wt.exe", [
          "-w",
          "new",
          "--title",
          title,
          "--suppressApplicationTitle",
          "powershell.exe",
          "-NoProfile",
          "-NoLogo",
          "-Command",
          reader,
        ])
      );
      const appeared = await waitFor(
        () => agent.ask("find", title),
        (v) => v === "yes",
        20_000
      );
      await new Promise((r) => setTimeout(r, 2500)); // let the reader start
      if (appeared !== "yes" || !(await activate(title))) {
        rows.push({
          target: `Windows Terminal ${withEnter ? "+ Agent Mode Enter" : "plain"}`,
          outcome: "not run",
          detail: "window or foreground missing",
        });
      } else {
        const result = await paste(title, text, withEnter);
        let got: string | null;
        if (withEnter) {
          got = await waitFor(
            async () => (existsSync(out) ? readFileSync(out, "utf8") : null),
            (v) => v !== null,
            5000
          );
        } else {
          const screen = await waitFor(
            async () => decode(await agent.ask("text", title)) || "",
            (v) => v.includes(text),
            3000
          );
          const count = screen.split(text).length - 1;
          got = count === 1 ? text : `${count} copies on screen`;
        }
        rows.push(
          fill(
            {
              target: `Windows Terminal ${withEnter ? "+ Agent Mode Enter" : "plain"}`,
              outcome: got === text ? "landed" : "wrong",
              detail: got === text ? "" : `read ${JSON.stringify(got).slice(0, 80)}`,
            },
            result
          )
        );
      }
      await agent.ask("close", title);
      rows[rows.length - 1].clipboardBack = await restoreClipboard();
    }

    // VS Code: its own throwaway profile, auto-save on so the paste reaches disk.
    {
      const codeExe = path.join(
        process.env.LOCALAPPDATA || "",
        "Programs",
        "Microsoft VS Code",
        "Code.exe"
      );
      if (!existsSync(codeExe)) {
        rows.push({ target: "VS Code", outcome: "not run", detail: "not installed" });
      } else {
        const userData = path.join(work, "code-user");
        mkdirSync(path.join(userData, "User"), { recursive: true });
        writeFileSync(
          path.join(userData, "User", "settings.json"),
          JSON.stringify({
            "files.autoSave": "afterDelay",
            "files.autoSaveDelay": 200,
            "window.restoreWindows": "none",
            "workbench.startupEditor": "none",
            "security.workspace.trust.enabled": false,
            "update.mode": "none",
            "telemetry.telemetryLevel": "off",
            "editor.formatOnPaste": false,
          })
        );
        const name = `pt-paste-${Date.now()}.txt`;
        const file = path.join(work, name);
        writeFileSync(file, "");
        const text = nextText();
        const code = spawn(
          codeExe,
          [
            "--user-data-dir",
            userData,
            "--extensions-dir",
            path.join(work, "code-ext"),
            "--new-window",
            "--disable-extensions",
            file,
          ],
          { windowsHide: false }
        );
        launched.push(code);
        const appeared = await waitFor(
          () => agent.ask("find", name),
          (v) => v === "yes",
          30_000
        );
        await new Promise((r) => setTimeout(r, 3000)); // editor focus settles
        if (appeared !== "yes" || !(await activate(name))) {
          rows.push({
            target: "VS Code",
            outcome: "not run",
            detail: "window or foreground missing",
          });
        } else {
          const result = await paste(name, text);
          const got = await waitFor(
            async () => readFileSync(file, "utf8"),
            (v) => v === text,
            5000
          );
          rows.push(
            fill(
              {
                target: "VS Code",
                outcome: got === text ? "landed" : "wrong",
                detail: got === text ? "" : `read ${JSON.stringify(got).slice(0, 80)}`,
              },
              result
            )
          );
        }
        await agent.ask("close", name);
        rows[rows.length - 1].clipboardBack = await restoreClipboard();
      }
    }
  } finally {
    await restoreClipboard().catch(() => {});
    agent.stop();
    for (const child of launched) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    await new Promise((r) => setTimeout(r, 2000));
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      /* a closing app may still hold a file */
    }
  }

  const summary = rows
    .map(
      (r) =>
        `${r.target}: ${r.outcome}${r.detail ? ` (${r.detail})` : ""}; evidence ${r.evidence}, ` +
        `chord ${r.chord}, terminal ${r.isTerminal}, process ${r.processName}, ` +
        `targetChanged ${r.targetChanged}, enterSent ${r.enterSent}, fallback ${r.fallback}, ` +
        `gate ${r.helperGateMs} ms, error ${r.error}, clipboard back ${r.clipboardBack}`
    )
    .join("\n");
  test.info().annotations.push({ type: "real-paste", description: summary });
  console.log(summary);
  expect(rows.filter((r) => r.outcome === "wrong")).toEqual([]);
  expect(rows.filter((r) => r.clipboardBack === false)).toEqual([]);
});
