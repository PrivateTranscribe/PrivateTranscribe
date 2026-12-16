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
 *
 * PT_REAL_PASTE_TIMING=1 runs the second test instead: one warm-up and ten
 * timed pastes each into Notepad and the Chromium textarea, from the
 * pasteText call until the text is readable in the field, with the helper's
 * own stage times taken from its stage lines as they arrive. It runs the same
 * on any commit that has pasteText and the stage lines, so one file times the
 * code before and after a change. PT_REAL_PASTE_OUT names a folder for the
 * rows and the summary.
 */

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
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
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
function Find-TextPattern([IntPtr]$h) {
  $root = [Windows.Automation.AutomationElement]::FromHandle($h)
  $all = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
  foreach ($el in $all) {
    $tp = $null
    if ($el.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern, [ref]$tp)) { return $tp }
  }
  return $null
}
function Read-UiaText([IntPtr]$h) {
  $tp = Find-TextPattern $h
  if ($tp -eq $null) { return $null }
  return $tp.DocumentRange.GetText(-1)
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
      'winshot' {
        # One window only, drawn by itself (PrintWindow), never the desktop.
        $sep = $arg.IndexOf([char]1); $h = [PtDesk]::Find($arg.Substring(0, $sep)); $file = $arg.Substring($sep + 1)
        if ($h -eq [IntPtr]::Zero) { $out = 'missing' } else {
          Add-Type -AssemblyName System.Drawing
          $r = New-Object PtDesk+RECT; [void][PtDesk]::GetWindowRect($h, [ref]$r)
          $bmp = New-Object Drawing.Bitmap ($r.Right - $r.Left), ($r.Bottom - $r.Top)
          $g = [Drawing.Graphics]::FromImage($bmp); $dc = $g.GetHdc()
          [void][PtDesk]::PrintWindow($h, $dc, 2); $g.ReleaseHdc($dc)
          $bmp.Save($file, [Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()
          $out = 'saved'
        }
      }
      'shot' {
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $b = [Windows.Forms.SystemInformation]::VirtualScreen
        $bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
        $g = [Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
        $bmp.Save($arg, [Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()
        $out = 'saved'
      }
      'arm' {
        $h = [PtDesk]::Find($arg)
        $global:armed = if ($h -eq [IntPtr]::Zero) { $null } else { Find-TextPattern $h }
        $out = if ($global:armed -eq $null) { 'no' } else { 'yes' }
      }
      'waittext' {
        # Polls the armed field until it holds exactly the text; answers the
        # epoch ms it first did, so the caller times paste-to-readable.
        $out = 'timeout'
        $sw = [Diagnostics.Stopwatch]::StartNew()
        while ($global:armed -ne $null -and $sw.ElapsedMilliseconds -lt 3000) {
          $t = $global:armed.DocumentRange.GetText(-1).TrimEnd([char]13, [char]10)
          if ($t -eq $arg) { $out = [string][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); break }
          Start-Sleep -Milliseconds 1
        }
      }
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
  test.skip(
    process.platform !== "win32" || process.env.PT_REAL_PASTE_TARGETS !== "1",
    "pastes into real windows; set PT_REAL_PASTE_TARGETS=1 in a quiet slot"
  );
  test.setTimeout(45 * 60_000);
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
    // Windows refuses a background SetForegroundWindow for about 200 s after
    // any input, the helper's own keystrokes included. Wait it out; never force.
    for (let tryNo = 0; tryNo < 17; tryNo++) {
      if ((await agent.ask("activate", title)) === "yes") return true;
      await new Promise((r) => setTimeout(r, 15_000));
    }
    return false;
  };

  /** Check the foreground, then paste through the app's own code. */
  const paste = async (title: string, text: string, sendEnter = false) => {
    const fg = decode(await agent.ask("fg")) || "";
    if (!fg.includes(title)) {
      throw new Error(`foreground is not the target (${title}); stopping before any paste`);
    }
    // PT_REAL_PASTE_SHOTS names a folder for a screenshot before and after
    // each paste, to see what a target showed when its text did not land.
    const shots = process.env.PT_REAL_PASTE_SHOTS;
    const shot = (when: string) =>
      shots
        ? agent.ask("shot", path.join(shots, `${title.replace(/[^\w.-]/g, "_")}-${when}.png`))
        : Promise.resolve("");
    if (shots) mkdirSync(shots, { recursive: true });
    await shot("before");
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
    await shot("after");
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
  // PT_REAL_PASTE_ONLY=chromium,notepad,terminal,vscode runs only those.
  const only = process.env.PT_REAL_PASTE_ONLY;
  const runs = (target: string) => !only || only.split(",").includes(target);

  try {
    // Chromium textarea and contenteditable: windows of the app itself.
    for (const kind of runs("chromium") ? (["textarea", "contenteditable"] as const) : []) {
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
    if (runs("notepad")) {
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
    for (const withEnter of runs("terminal") ? [false, true] : []) {
      const title = `PT-terminal-${withEnter ? "enter" : "plain"}-${Date.now()}`;
      const out = path.join(work, `${title}.txt`);
      const text = nextText();
      // Encoded: wt.exe splits its own command line at every ";".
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
          "-EncodedCommand",
          Buffer.from(reader, "utf16le").toString("base64"),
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
          // The terminal's screen buffer drops the emoji's variation selector
          // (U+FE0F); the program still receives it, as the Enter case shows.
          const plain = (value: string) => value.replace(/️/g, "");
          const screen = await waitFor(
            async () => plain(decode(await agent.ask("text", title)) || ""),
            (v) => v.includes(plain(text)),
            3000
          );
          const count = screen.split(plain(text)).length - 1;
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
    if (runs("vscode")) {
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
            // A fresh profile must open straight into the editor, with the caret.
            "workbench.welcomePage.walkthroughs.openOnInstall": false,
            "workbench.tips.enabled": false,
            "workbench.secondarySideBar.defaultVisibility": "hidden",
            "chat.disableAIFeatures": true,
          })
        );
        const name = `pt-paste-${Date.now()}.txt`;
        const file = path.join(work, name);
        writeFileSync(file, "");
        const text = nextText();
        // PT_REAL_PASTE_IDLE_MS: no input from this check for that long first,
        // so Windows' foreground lock has run out when VS Code opens.
        await new Promise((r) => setTimeout(r, Number(process.env.PT_REAL_PASTE_IDLE_MS || 0)));
        // Windows lets a process the foreground process started take the
        // foreground. So the test app takes the focus the way the Chromium
        // targets do, and starts VS Code from its own main process; nothing
        // here calls SetForegroundWindow on VS Code.
        const codeArgs = [
          "--user-data-dir",
          userData,
          "--extensions-dir",
          path.join(work, "code-ext"),
          "--new-window",
          "--disable-extensions",
          "--disable-workspace-trust",
          "--skip-welcome",
          "--skip-release-notes",
          "--goto",
          `${file}:1:1`,
        ];
        const clock = () => new Date().toTimeString().slice(0, 8);
        const codePid = await electronApp.evaluate(
          async ({ BrowserWindow, app }, { codeExe, codeArgs }) => {
            const w = new BrowserWindow({ width: 320, height: 160, show: true, title: "PT-focus" });
            await w.loadURL("data:text/html,<title>PT-focus</title>");
            w.show();
            app.focus({ steal: true });
            w.focus();
            const { spawn: spawnFromMain } = (process as any).mainModule.require(
              "node:child_process"
            );
            const child = spawnFromMain(codeExe, codeArgs, { detached: true, stdio: "ignore" });
            child.unref();
            setTimeout(() => w.destroy(), 5000);
            return child.pid as number;
          },
          { codeExe, codeArgs }
        );
        console.log(`PT-CLOCK vscode launch ${clock()} (pid ${codePid})`);
        const appeared = await waitFor(
          () => agent.ask("find", name),
          (v) => v === "yes",
          30_000
        );
        // Only watch the foreground; never ask for it.
        const inFront = await waitFor(
          async () => (decode(await agent.ask("fg")) || "").includes(name),
          (v) => v,
          30_000
        );
        await new Promise((r) => setTimeout(r, 3000)); // editor focus settles
        const killCode = () => {
          if (codePid) spawn("taskkill", ["/PID", String(codePid), "/T", "/F"]);
        };
        launched.push({ kill: killCode } as unknown as ChildProcess);
        // Not in front by itself: ask the usual way, once per try, never forced.
        if (appeared !== "yes" || !(inFront || (await activate(name)))) {
          rows.push({
            target: "VS Code",
            outcome: "not run",
            detail: "window or foreground missing",
          });
        } else {
          const shots = process.env.PT_REAL_PASTE_SHOTS;
          if (shots) {
            mkdirSync(shots, { recursive: true });
            await agent.ask("winshot", `${name}\u0001${path.join(shots, "vscode-before.png")}`);
          }
          console.log(`PT-CLOCK vscode paste ${new Date().toTimeString().slice(0, 8)}`);
          const result = await paste(name, text);
          if (shots) {
            await agent.ask("winshot", `${name}\u0001${path.join(shots, "vscode-after.png")}`);
          }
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

const TIMED_PASTES = 10;

/** Nearest-rank percentile, as the stage benchmark reads p90. */
function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

test("times a real paste from the call until the text is readable", async ({ electronApp }) => {
  test.skip(
    process.platform !== "win32" || process.env.PT_REAL_PASTE_TIMING !== "1",
    "pastes into real windows; set PT_REAL_PASTE_TIMING=1 in a quiet slot"
  );
  test.setTimeout(20 * 60_000);
  await installAppRequire(electronApp);
  const work = mkdtempSync(path.join(tmpdir(), "pt-paste-timing-"));
  const agent = await startAgent();
  const launched: ChildProcess[] = [];
  type TimedRow = {
    target: string;
    index: number;
    outcome: "landed" | "wrong" | "not run";
    landedMs?: number;
    callMs?: number;
    spans?: Record<string, number>;
    timings?: Record<string, number>;
  };
  const rows: TimedRow[] = [];

  await electronApp.evaluate(async ({ clipboard }) => {
    const g = globalThis as any;
    const ClipboardManager = g.__ptE2eRequire("src/helpers/clipboard.js");
    const { snapshotClipboard } = g.__ptE2eRequire("src/helpers/clipboardSnapshot.js");
    const manager = new ClipboardManager();
    // When each of the helper's stage lines arrives, on main's clock. Every
    // commit's helper prints them, whether or not its clipboard.js reads them.
    const spawnHelper = manager._spawnFastPaste.bind(manager);
    manager._spawnFastPaste = (helperPath: string, args: string[]) => {
      const stages: Record<string, number> = { spawn: performance.now() };
      g.__ptStages = stages;
      const child = spawnHelper(helperPath, args);
      let pending = "";
      child.stderr.on("data", (d: Buffer) => {
        const at = performance.now();
        pending += d.toString();
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("PT_PASTE_STAGE ")) stages[line.slice(15).trim()] ??= at;
        }
      });
      child.on("exit", () => (stages.exit = performance.now()));
      return child;
    };
    g.__ptReal = { manager, saved: await snapshotClipboard(clipboard) };
  });
  const restoreClipboard = () =>
    electronApp.evaluate(async ({ clipboard, ClipboardItem }) => {
      const g = globalThis as any;
      const snap = g.__ptE2eRequire("src/helpers/clipboardSnapshot.js");
      await snap.restoreClipboard(clipboard, ClipboardItem, g.__ptReal.saved, {
        clearWhenEmpty: true,
      });
    });

  /** Paste through the app's own code; times on main's clocks. */
  const timedPaste = (text: string) =>
    electronApp.evaluate(async (_e, text) => {
      const g = globalThis as any;
      g.__ptStages = {};
      const startedAt = Date.now();
      const started = performance.now();
      let result: any = null;
      try {
        result = await g.__ptReal.manager.pasteText(text, {});
      } catch {
        result = null;
      }
      const callMs = performance.now() - started;
      await new Promise((done) => setTimeout(done, 300));
      const s = g.__ptStages as Record<string, number>;
      const order = [
        "spawn",
        "started",
        "clipboard",
        "accessibility",
        "gate",
        "input",
        "dispatched",
        "observed",
        "exit",
      ];
      const spans: Record<string, number> = {};
      if (s.spawn !== undefined) spans.callToSpawnMs = s.spawn - started;
      let previous: string | null = null;
      for (const name of order) {
        if (s[name] === undefined) continue;
        if (previous)
          spans[`${previous}To${name[0].toUpperCase()}${name.slice(1)}Ms`] = s[name] - s[previous];
        previous = name;
      }
      if (s.spawn !== undefined && s.input !== undefined) spans.spawnToInputMs = s.input - s.spawn;
      const timings: Record<string, number> = {};
      for (const [key, value] of Object.entries(result?.timings || {})) {
        if (typeof value === "number") timings[key] = value;
      }
      return { startedAt, callMs, spans, timings, delivered: result?.delivered === true };
    }, text);

  const activate = async (title: string) => {
    // Windows refuses a background SetForegroundWindow for about 200 s after
    // any input, the helper's own keystrokes included. Wait it out; never force.
    for (let tryNo = 0; tryNo < 17; tryNo++) {
      if ((await agent.ask("activate", title)) === "yes") return true;
      await new Promise((r) => setTimeout(r, 15_000));
    }
    return false;
  };
  const inFront = async (title: string) => (decode(await agent.ask("fg")) || "").includes(title);

  try {
    // The Chromium textarea, a window of the app itself.
    {
      const title = `PT-timing-textarea-${Date.now()}`;
      const html =
        `<title>${title}</title><textarea autofocus id="f" style="width:96vw;height:90vh"></textarea>` +
        `<script>const f=document.getElementById('f');window.__inputAt=null;` +
        `f.addEventListener('input',()=>{if(window.__inputAt===null)window.__inputAt=Date.now()});` +
        `window.__reset=()=>{f.value='';window.__inputAt=null;f.focus()};</script>`;
      await electronApp.evaluate(
        async ({ BrowserWindow, app }, { html, title }) => {
          const g = globalThis as any;
          const w = new BrowserWindow({ width: 640, height: 320, show: true, title });
          await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
          g.__ptTimingWindow = w;
          w.show();
          app.focus({ steal: true });
          w.focus();
        },
        { html, title }
      );
      const ready = await activate(title);
      for (let index = 0; index <= TIMED_PASTES; index++) {
        const text = `PT paste check ${index} æøå ÆØÅ 🎙️ ok`;
        await electronApp.evaluate(() =>
          (globalThis as any).__ptTimingWindow.webContents.executeJavaScript("window.__reset()")
        );
        if (!ready || !(await inFront(title))) {
          rows.push({ target: "Chromium textarea", index, outcome: "not run" });
          continue;
        }
        const paste = await timedPaste(text);
        const field = await waitFor(
          () =>
            electronApp.evaluate(() =>
              (globalThis as any).__ptTimingWindow.webContents.executeJavaScript(
                "({ value: document.getElementById('f').value, at: window.__inputAt })"
              )
            ),
          (v: any) => v.value === text,
          3000
        );
        rows.push({
          target: "Chromium textarea",
          index,
          outcome: field.value === text ? "landed" : "wrong",
          landedMs: field.at === null ? undefined : field.at - paste.startedAt,
          callMs: paste.callMs,
          spans: paste.spans,
          timings: paste.timings,
        });
        await restoreClipboard();
        await new Promise((r) => setTimeout(r, 700));
      }
      await electronApp.evaluate(() => (globalThis as any).__ptTimingWindow.destroy());
    }

    // Notepad on a fresh temp file, read through UI Automation.
    {
      const name = `pt-timing-${Date.now()}.txt`;
      const file = path.join(work, name);
      writeFileSync(file, "");
      launched.push(spawn("notepad.exe", [file]));
      const appeared = await waitFor(
        () => agent.ask("find", name),
        (v) => v === "yes",
        15_000
      );
      const ready = appeared === "yes" && (await activate(name));
      for (let index = 0; index <= TIMED_PASTES; index++) {
        const text = `PT paste check ${index} æøå ÆØÅ 🎙️ ok`;
        if (!ready || (await agent.ask("clear", name)) !== "cleared" || !(await inFront(name))) {
          rows.push({ target: "Notepad", index, outcome: "not run" });
          continue;
        }
        await agent.ask("arm", name);
        const readable = agent.ask("waittext", text);
        const paste = await timedPaste(text);
        const at = await readable;
        rows.push({
          target: "Notepad",
          index,
          outcome: /^\d+$/.test(at) ? "landed" : "wrong",
          landedMs: /^\d+$/.test(at) ? Number(at) - paste.startedAt : undefined,
          callMs: paste.callMs,
          spans: paste.spans,
          timings: paste.timings,
        });
        await restoreClipboard();
        await new Promise((r) => setTimeout(r, 700));
      }
      await agent.ask("clear", name);
      await agent.ask("close", name);
      await new Promise((r) => setTimeout(r, 1500));
      await agent.ask("dontsave");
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

  // The summary leaves out each target's warm-up paste (index 0).
  const lines: string[] = [];
  for (const target of ["Chromium textarea", "Notepad"]) {
    const timed = rows.filter((r) => r.target === target && r.index > 0);
    const landed = timed.filter((r) => r.outcome === "landed");
    lines.push(
      `${target}: ${landed.length} landed, ${timed.filter((r) => r.outcome === "wrong").length} wrong, ` +
        `${timed.filter((r) => r.outcome === "not run").length} not run`
    );
    const series: Record<string, number[]> = {};
    const add = (key: string, value: number | undefined) => {
      if (typeof value === "number" && Number.isFinite(value)) (series[key] ||= []).push(value);
    };
    for (const row of landed) {
      add("landedMs", row.landedMs);
      add("callMs", row.callMs);
      for (const [key, value] of Object.entries(row.spans || {})) add(`helper.${key}`, value);
      for (const [key, value] of Object.entries(row.timings || {})) add(`timings.${key}`, value);
    }
    for (const [key, values] of Object.entries(series)) {
      lines.push(
        `  ${key}: median ${percentile(values, 50)?.toFixed(1)} ms, p90 ${percentile(values, 90)?.toFixed(1)} ms (n=${values.length})`
      );
    }
  }
  const summary = lines.join("\n");
  console.log(summary);
  test.info().annotations.push({ type: "paste-timing", description: summary });
  const out = process.env.PT_REAL_PASTE_OUT;
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "paste-timing-rows.json"), JSON.stringify(rows, null, 2));
    writeFileSync(path.join(out, "paste-timing-summary.txt"), `${summary}\n`);
  }
  expect(rows.filter((r) => r.outcome === "wrong")).toEqual([]);
});
