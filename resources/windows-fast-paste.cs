// Windows fast paste helper for PrivateTranscribe.
//
// Detects the foreground window, decides whether it is a terminal emulator, and
// sends the matching paste chord with Win32 SendInput:
//   - Ctrl+V        for ordinary applications
//   - Ctrl+Shift+V  for terminal emulators (Windows Terminal, conhost, mintty, ...)
//
// Detection uses the window class name first and the owning executable name as a
// fallback for Electron-based terminals, which all share Chrome_WidgetWin_1.
// Only the class name and executable name are read. The window title is
// deliberately never read: titles routinely contain document names, URLs, and
// other user content that this helper has no reason to see.
//
// With --text-stdin the app sends the text it just put on the clipboard over
// standard input, as UTF-8, and the helper compares the target against that
// instead of reading the clipboard back. The text never appears in an argument,
// so it never lands in a process list or a log. Without the flag, or when stdin
// gives nothing in time, it reads the clipboard as before.
//
// Right before Ctrl+V it waits at a gate: until --min-delay-ms has passed since
// the app's clipboard write (the app passes what is left of its floor), and
// then until no other window holds the clipboard open, at most 100 ms.
// Clipboard history, clipboard managers and remote-desktop or VM clipboard sync
// open the clipboard right after a write; a target whose own OpenClipboard
// fails then pastes nothing, or the previous text.
//
// With --send-enter (Agent Mode's spoken "send") it also presses Enter after the
// paste, but only when the paste was seen to land or could not be observed at
// all. A paste that was watched and never arrived gets no Enter: submitting an
// input box the transcript is not in would send whatever else was sitting there.
//
// Terminal class/executable lists adapted from OpenWhispr's windows-fast-paste.c
// (MIT License, Copyright (c) 2024 OpenWhispr Team).
//
// Built by scripts/build-windows-fast-paste.js with the in-box .NET Framework
// compiler, so contributors need no extra toolchain. It is a plain compiled
// executable rather than an inline PowerShell script because dynamically
// evaluated PowerShell is submitted to AMSI and triggered antivirus heuristics.

using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

internal static class WindowsFastPaste
{
    private static bool targetChanged;
    private static int heldModifierCount;
    private static long clipboardBusyMs;

    // How long the gate waits at most for another window to let go of the
    // clipboard before it sends the paste anyway. The old clipboard read gave
    // the same 100 ms.
    private const int ClipboardFreeDeadlineMs = 100;

    private static void WriteStage(string stage)
    {
        try
        {
            Console.Error.WriteLine("PT_PASTE_STAGE " + stage);
            Console.Error.Flush();
        }
        catch { /* Diagnostic output is optional, including a closed pipe. */ }
    }

    private sealed class AccessibleTextSnapshot
    {
        public string Text;
        public int[] RuntimeId;
    }

    // What the helper actually observed, which is not the same question as
    // whether the paste worked. "absent" means it watched the focused field
    // throughout and the text never arrived. "none" means it could not read the
    // field at all, so it knows nothing either way and the caller must not
    // report a failure it cannot back.
    private const string EvidenceInserted = "inserted";
    private const string EvidenceAbsent = "absent";
    private const string EvidenceNone = "none";

    private static readonly string[] TerminalWindowClasses =
    {
        "ConsoleWindowClass",
        "CASCADIA_HOSTING_WINDOW_CLASS",
        "mintty",
        "VirtualConsoleClass",
        "PuTTY",
        "Alacritty",
        "org.wezfurlong.wezterm",
        "Hyper",
        "TMobaXterm",
        "kitty",
    };

    // Electron-based terminals share Chrome_WidgetWin_1 with every other Electron
    // app, so they are matched on the executable name instead.
    private static readonly string[] TerminalExecutables =
    {
        "termius",
        "tabby",
        "wave",
        "rio",
        "warp",
        "wezterm-gui",
    };

    private const int VkLShift = 0xA0;
    private const int VkRShift = 0xA1;
    private const int VkLControl = 0xA2;
    private const int VkRControl = 0xA3;
    private const int VkLMenu = 0xA4;
    private const int VkRMenu = 0xA5;
    private const int VkLWin = 0x5B;
    private const int VkRWin = 0x5C;
    private const int VkV = 0x56;
    private const int VkReturn = 0x0D;

    // How long to let an unobservable target digest the paste before Enter
    // follows it. Terminals and elevated windows give no accessible text, so
    // there is nothing to wait on except time; too short and Enter lands before
    // the pasted text and submits an empty line.
    private const int EnterSettleMs = 150;

    // Modifiers the user may still be holding from the dictation hotkey. Any of
    // them left down would turn Ctrl+V into Ctrl+Alt+V (or similar) and the paste
    // would silently do nothing.
    private static readonly ushort[] ModifierKeys =
    {
        VkLControl, VkRControl,
        VkLShift, VkRShift,
        VkLMenu, VkRMenu,
        VkLWin, VkRWin,
    };

    [STAThread]
    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        WriteStage("started");
        bool detectOnly = Array.IndexOf(args, "--detect-only") >= 0;
        bool sendEnter = Array.IndexOf(args, "--send-enter") >= 0;
        bool textOnStdin = Array.IndexOf(args, "--text-stdin") >= 0;
        int minDelayMs = ReadIntArgument(args, "--min-delay-ms", 0, 1000);

        IntPtr window = GetForegroundWindow();
        if (window == IntPtr.Zero)
        {
            Console.Error.Write("no foreground window");
            return 2;
        }

        string windowClass = ReadWindowClass(window);
        string processName = ReadProcessName(window);
        bool isTerminal = IsTerminalWindowClass(windowClass) || IsTerminalExecutable(processName);

        if (detectOnly)
        {
            if (textOnStdin)
            {
                // Lets a test check where the expected text came from and how
                // it decoded, without sending a key: the source, the length,
                // and for stdin a checksum. Never the text.
                string source;
                string expected = ReadExpectedText(true, out source);
                Console.Write(
                    "{\"textSource\":\"" + source + "\"" +
                    ",\"textLength\":" + expected.Length +
                    (source == "stdin" ? ",\"textChecksum\":" + Checksum(expected) : "") + "}");
                return 0;
            }
            WriteResult(EvidenceNone, false, isTerminal, windowClass, processName, sendEnter, false);
            return 0;
        }

        WriteStage("clipboard");
        string textSource;
        string clipboardText = ReadExpectedText(textOnStdin, out textSource);
        // A cold or hung accessibility provider must not prevent Ctrl+V. UIA
        // calls run off the input thread and only get a short observation budget.
        WriteStage("accessibility");
        AccessibleTextSnapshot textBefore = ObserveWithDeadline(ReadFocusedAccessibleText, 100);

        WriteStage("gate");
        WaitAtPasteGate(minDelayMs);

        targetChanged = GetForegroundWindow() != window;
        WriteStage("input");
        ushort[] heldModifiers = ReleaseHeldModifiers();
        heldModifierCount = heldModifiers.Length;
        bool sent = SendPasteChord(isTerminal);
        RestoreHeldModifiers(heldModifiers);

        if (!sent)
        {
            Console.Error.Write("SendInput failed with error " + Marshal.GetLastWin32Error());
            return 1;
        }

        WriteStage("dispatched");

        string evidence = ObserveWithDeadline(
            delegate { return ConfirmAccessibleInsertion(textBefore, clipboardText); }, 500)
            ?? EvidenceNone;
        WriteStage("observed");

        bool enterSent = false;
        if (sendEnter && evidence != EvidenceAbsent)
        {
            if (evidence == EvidenceNone)
            {
                Thread.Sleep(EnterSettleMs);
            }
            enterSent = SendEnterKey();
        }

        WriteResult(evidence, true, isTerminal, windowClass, processName, sendEnter, enterSent);
        return 0;
    }

    // UI Automation crosses into another process and can block indefinitely.
    // Use an MTA worker per observation, as recommended for UIA clients. A
    // timed-out worker is background-only and dies when this short-lived helper
    // exits. It can only read; it can never send a late paste or Enter.
    private static T ObserveWithDeadline<T>(
        Func<T> observe, int timeoutMs, ApartmentState apartment = ApartmentState.MTA) where T : class
    {
        T result = null;
        Thread worker = new Thread(delegate()
        {
            try { result = observe(); }
            catch { /* Observation is optional; delivery is not. */ }
        });
        worker.IsBackground = true;
        worker.SetApartmentState(apartment);
        worker.Start();
        return worker.Join(timeoutMs) ? result : null;
    }

    // Clipboard access is only needed to confirm insertion. OLE clipboard
    // reads can block on another process, just like UI Automation. Never let
    // that optional observation prevent Ctrl+V. Windows Forms requires STA.
    private static string ReadClipboardWithDeadline(Func<string> read)
    {
        return ObserveWithDeadline(read, 100, ApartmentState.STA) ?? string.Empty;
    }

    // The text the paste should put in the field: from stdin when the app sent
    // it, else from the clipboard as before. An empty stdin counts as nothing
    // sent, so a write that failed in the app still gets the clipboard read
    // rather than ending as "none" with the clipboard never restored.
    private static string ReadExpectedText(bool textOnStdin, out string source)
    {
        if (textOnStdin)
        {
            string fromStdin = ReadStdinWithDeadline();
            if (!string.IsNullOrEmpty(fromStdin))
            {
                source = "stdin";
                return fromStdin;
            }
        }
        source = "clipboard";
        return ReadClipboardWithDeadline(ReadClipboardText);
    }

    // Waits out what is left of the app's floor after its clipboard write,
    // counted from this process's creation, which came after the app worked
    // the remainder out, so the floor can only come out longer. Then waits,
    // at most ClipboardFreeDeadlineMs, until no window holds the clipboard
    // open, and sends anyway after that. A window that opened the clipboard
    // with no owner window is invisible to this check.
    private static void WaitAtPasteGate(int minDelayMs)
    {
        if (minDelayMs > 0)
        {
            try
            {
                double sinceStart =
                    (DateTime.Now - Process.GetCurrentProcess().StartTime).TotalMilliseconds;
                int left = minDelayMs - (int)sinceStart;
                if (left > 0)
                {
                    Thread.Sleep(Math.Min(left, minDelayMs));
                }
            }
            catch
            {
                Thread.Sleep(minDelayMs);
            }
        }

        Stopwatch busy = Stopwatch.StartNew();
        while (GetOpenClipboardWindow() != IntPtr.Zero &&
               busy.ElapsedMilliseconds < ClipboardFreeDeadlineMs)
        {
            Thread.Sleep(2);
        }
        clipboardBusyMs = busy.ElapsedMilliseconds;
    }

    private static int ReadIntArgument(string[] args, string name, int min, int max)
    {
        int index = Array.IndexOf(args, name);
        int value;
        if (index >= 0 && index + 1 < args.Length && int.TryParse(args[index + 1], out value))
        {
            return Math.Max(min, Math.Min(max, value));
        }
        return min;
    }

    // The app writes the whole text and closes stdin right after it starts the
    // helper, so this normally returns at once. Decoded as UTF-8 explicitly:
    // Console.In would use the console code page and mangle æøå. Null when
    // nothing arrived in time; ReadExpectedText then reads the clipboard.
    private static string ReadStdinWithDeadline()
    {
        return ObserveWithDeadline<string>(ReadStdinText, 100);
    }

    private static string ReadStdinText()
    {
        using (System.IO.Stream input = Console.OpenStandardInput())
        using (System.IO.StreamReader reader = new System.IO.StreamReader(
            input, new UTF8Encoding(false, false), false))
        {
            return reader.ReadToEnd();
        }
    }

    // 32-bit FNV-1a over the UTF-16 code units, matching the test's own.
    private static uint Checksum(string value)
    {
        uint hash = 2166136261;
        if (value == null)
        {
            return hash;
        }
        foreach (char character in value)
        {
            hash ^= character;
            hash = unchecked(hash * 16777619);
        }
        return hash;
    }

    private static void WriteResult(
        string evidence,
        bool dispatched,
        bool isTerminal,
        string windowClass,
        string processName,
        bool sendEnter,
        bool enterSent)
    {
        Console.Write(
            "{\"pasted\":" + (evidence == EvidenceInserted ? "true" : "false") +
            ",\"evidence\":\"" + evidence + "\"" +
            ",\"dispatched\":" + (dispatched ? "true" : "false") +
            ",\"sendEnter\":" + (sendEnter ? "true" : "false") +
            ",\"enterSent\":" + (enterSent ? "true" : "false") +
            ",\"isTerminal\":" + (isTerminal ? "true" : "false") +
            ",\"targetChanged\":" + (targetChanged ? "true" : "false") +
            ",\"heldModifierCount\":" + heldModifierCount +
            ",\"clipboardBusyMs\":" + clipboardBusyMs +
            ",\"windowClass\":\"" + EscapeJson(windowClass) +
            "\",\"processName\":\"" + EscapeJson(processName) +
            "\",\"chord\":\"" + (isTerminal ? "ctrl+shift+v" : "ctrl+v") + "\"}");
    }

    // SendInput success proves only that Windows accepted the key events. Report
    // insertion only when the focused accessible text changes and contains the
    // clipboard text. Captured content stays in this process and is never
    // written to stdout, stderr, logs, analytics, or disk.
    //
    // A target that never gives a readable snapshot of the same focused element
    // reports "none" rather than "absent". Elevated windows, protected fields
    // and apps with no accessible text at all land there, and calling that a
    // failed paste puts a false warning in front of the user.
    private static string ConfirmAccessibleInsertion(
        AccessibleTextSnapshot textBefore,
        string clipboardText)
    {
        if (textBefore == null || string.IsNullOrEmpty(clipboardText))
        {
            return EvidenceNone;
        }

        string normalizedBefore = NormalizeNewlines(textBefore.Text);
        string normalizedClipboard = NormalizeNewlines(clipboardText);
        int occurrencesBefore = CountOccurrences(normalizedBefore, normalizedClipboard);
        bool watchedTheSameField = false;
        for (int attempt = 0; attempt < 12; attempt++)
        {
            Thread.Sleep(25);
            AccessibleTextSnapshot textAfter = ReadFocusedAccessibleText();
            if (textAfter == null || !SameRuntimeId(textBefore.RuntimeId, textAfter.RuntimeId))
            {
                continue;
            }

            watchedTheSameField = true;
            string normalizedAfter = NormalizeNewlines(textAfter.Text);
            if (!string.Equals(normalizedAfter, normalizedBefore, StringComparison.Ordinal) &&
                CountOccurrences(normalizedAfter, normalizedClipboard) > occurrencesBefore)
            {
                return EvidenceInserted;
            }
        }
        return watchedTheSameField ? EvidenceAbsent : EvidenceNone;
    }

    private static string ReadClipboardText()
    {
        try
        {
            return Clipboard.GetText(TextDataFormat.UnicodeText);
        }
        catch
        {
            return string.Empty;
        }
    }

    private static AccessibleTextSnapshot ReadFocusedAccessibleText()
    {
        try
        {
            AutomationElement focused = AutomationElement.FocusedElement;
            if (focused == null)
            {
                return null;
            }

            int[] runtimeId = focused.GetRuntimeId();
            if (runtimeId == null || runtimeId.Length == 0)
            {
                return null;
            }

            object pattern;

            // TextPattern is tried first because it is the only one that means
            // the same thing everywhere. Chromium also exposes ValuePattern on a
            // Document element, but there the value is the document URL, not the
            // text, so a contenteditable composer (Claude Desktop, Slack, Notion)
            // read the same before and after every paste and insertion was never
            // confirmed. Where both exist on a plain input they agree.
            if (focused.TryGetCurrentPattern(TextPattern.Pattern, out pattern))
            {
                // Bound the local read rather than retaining an arbitrary document.
                // Missing evidence is a safe false negative: the caller preserves
                // the transcript in history and on the clipboard.
                return new AccessibleTextSnapshot
                {
                    Text = ((TextPattern)pattern).DocumentRange.GetText(131072) ?? string.Empty,
                    RuntimeId = runtimeId,
                };
            }

            if (focused.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
            {
                return new AccessibleTextSnapshot
                {
                    Text = ((ValuePattern)pattern).Current.Value ?? string.Empty,
                    RuntimeId = runtimeId,
                };
            }
        }
        catch
        {
            // Elevated, protected, or non-accessible targets remain unconfirmed.
        }
        return null;
    }

    private static bool SameRuntimeId(int[] left, int[] right)
    {
        if (left == null || right == null || left.Length != right.Length)
        {
            return false;
        }
        for (int index = 0; index < left.Length; index++)
        {
            if (left[index] != right[index])
            {
                return false;
            }
        }
        return true;
    }

    private static string NormalizeNewlines(string value)
    {
        return (value ?? string.Empty).Replace("\r\n", "\n").Replace("\r", "\n");
    }

    private static int CountOccurrences(string value, string candidate)
    {
        if (string.IsNullOrEmpty(value) || string.IsNullOrEmpty(candidate))
        {
            return 0;
        }

        int count = 0;
        int offset = 0;
        while ((offset = value.IndexOf(candidate, offset, StringComparison.Ordinal)) >= 0)
        {
            count++;
            offset += candidate.Length;
        }
        return count;
    }

    private static string ReadWindowClass(IntPtr window)
    {
        StringBuilder buffer = new StringBuilder(256);
        int length = GetClassName(window, buffer, buffer.Capacity);
        return length > 0 ? buffer.ToString() : string.Empty;
    }

    private static string ReadProcessName(IntPtr window)
    {
        try
        {
            uint processId;
            GetWindowThreadProcessId(window, out processId);
            if (processId == 0)
            {
                return string.Empty;
            }

            return Process.GetProcessById((int)processId).ProcessName ?? string.Empty;
        }
        catch
        {
            // Reading the owner of an elevated or exiting window can fail. The
            // window class check above is enough on its own.
            return string.Empty;
        }
    }

    private static bool IsTerminalWindowClass(string windowClass)
    {
        if (string.IsNullOrEmpty(windowClass))
        {
            return false;
        }

        foreach (string candidate in TerminalWindowClasses)
        {
            if (string.Equals(windowClass, candidate, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsTerminalExecutable(string processName)
    {
        if (string.IsNullOrEmpty(processName))
        {
            return false;
        }

        foreach (string candidate in TerminalExecutables)
        {
            if (string.Equals(processName, candidate, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static ushort[] ReleaseHeldModifiers()
    {
        System.Collections.Generic.List<ushort> held = new System.Collections.Generic.List<ushort>();
        foreach (ushort key in ModifierKeys)
        {
            if ((GetAsyncKeyState(key) & 0x8000) != 0)
            {
                held.Add(key);
            }
        }

        if (held.Count == 0)
        {
            return new ushort[0];
        }

        INPUT[] inputs = new INPUT[held.Count];
        for (int index = 0; index < held.Count; index++)
        {
            inputs[index] = KeyInput(held[index], KeyEventKeyUp);
        }
        SendInputs(inputs);
        return held.ToArray();
    }

    private static void RestoreHeldModifiers(ushort[] heldModifiers)
    {
        if (heldModifiers.Length == 0)
        {
            return;
        }

        INPUT[] inputs = new INPUT[heldModifiers.Length];
        for (int index = 0; index < heldModifiers.Length; index++)
        {
            inputs[index] = KeyInput(heldModifiers[index], 0);
        }
        SendInputs(inputs);
    }

    private static bool SendPasteChord(bool isTerminal)
    {
        INPUT[] inputs = isTerminal
            ? new[]
            {
                KeyInput(VkLControl, 0),
                KeyInput(VkLShift, 0),
                KeyInput(VkV, 0),
                KeyInput(VkV, KeyEventKeyUp),
                KeyInput(VkLShift, KeyEventKeyUp),
                KeyInput(VkLControl, KeyEventKeyUp),
            }
            : new[]
            {
                KeyInput(VkLControl, 0),
                KeyInput(VkV, 0),
                KeyInput(VkV, KeyEventKeyUp),
                KeyInput(VkLControl, KeyEventKeyUp),
            };

        return SendInputs(inputs);
    }

    // Same modifier hygiene as the paste chord: a Ctrl still held from the
    // hotkey would turn Enter into Ctrl+Enter, which many editors bind to
    // something else entirely.
    private static bool SendEnterKey()
    {
        ushort[] heldModifiers = ReleaseHeldModifiers();
        bool sent = SendInputs(new[]
        {
            KeyInput(VkReturn, 0),
            KeyInput(VkReturn, KeyEventKeyUp),
        });
        RestoreHeldModifiers(heldModifiers);
        return sent;
    }

    private static bool SendInputs(INPUT[] inputs)
    {
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        return sent == (uint)inputs.Length;
    }

    private static INPUT KeyInput(ushort virtualKey, uint flags)
    {
        INPUT input = new INPUT();
        input.type = InputKeyboard;
        input.union.keyboard.wVk = virtualKey;
        input.union.keyboard.wScan = (ushort)MapVirtualKey(virtualKey, MapVkToVsc);
        input.union.keyboard.dwFlags = flags;
        input.union.keyboard.time = 0;
        input.union.keyboard.dwExtraInfo = IntPtr.Zero;
        return input;
    }

    private static string EscapeJson(string value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return string.Empty;
        }

        StringBuilder result = new StringBuilder(value.Length);
        foreach (char character in value)
        {
            switch (character)
            {
                case '\\': result.Append("\\\\"); break;
                case '"': result.Append("\\\""); break;
                case '\b': result.Append("\\b"); break;
                case '\f': result.Append("\\f"); break;
                case '\n': result.Append("\\n"); break;
                case '\r': result.Append("\\r"); break;
                case '\t': result.Append("\\t"); break;
                default:
                    if (character < 0x20)
                    {
                        result.Append("\\u").Append(((int)character).ToString("x4"));
                    }
                    else
                    {
                        result.Append(character);
                    }
                    break;
            }
        }
        return result.ToString();
    }

    private const uint InputKeyboard = 1;
    private const uint KeyEventKeyUp = 0x0002;
    private const uint MapVkToVsc = 0x00;

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    // The union must be laid out over the largest member (MOUSEINPUT) or SendInput
    // rejects the wrong structure size.
    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mouse;
        [FieldOffset(0)] public KEYBDINPUT keyboard;
        [FieldOffset(0)] public HARDWAREINPUT hardware;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint type;
        public INPUTUNION union;
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetOpenClipboardWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    private static extern uint MapVirtualKey(uint uCode, uint uMapType);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
}
