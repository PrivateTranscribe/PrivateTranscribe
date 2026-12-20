// One app's sound, for PrivateTranscribe's call transcripts.
//
// Writes what ONE app plays, and nothing else on the PC, to stdout as raw
// 16 kHz mono 16-bit PCM. Windows makes that copy itself (WASAPI process
// loopback), so it does not matter which output device the app plays on, the
// app is not touched, and the user keeps hearing it as before.
//
// Usage:
//
//   windows-app-audio.exe --name=Discord     the running app with that name
//   windows-app-audio.exe --pid=1234         the app that process belongs to
//
// An app such as Discord is several processes with the same name, and the one
// that plays the sound is not the one that started first. Both options climb to
// the oldest process of that name, and Windows then includes all its children.
//
// Status is one JSON object per line on stderr:
//
//   {"event":"started","pid":1234}
//   {"event":"error","step":"find","code":"not-running"}
//   {"event":"ended","reason":"app-closed"}
//
// The helper stops when its stdin closes, so it can never outlive the app that
// started it, and when the captured app exits. While the captured app is quiet
// Windows still delivers silence at the normal rate, so the byte count on
// stdout is a clock.
//
// Needs Windows 10 version 2004 (build 19041) or later; on an older Windows the
// activate step fails and says so.
//
// Built by scripts/build-windows-app-audio.js with the in-box .NET Framework
// compiler, so contributors need no extra toolchain.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static class WindowsAppAudio
{
    private const int SampleRate = 16000;
    private const string LoopbackDevice = "VAD\\Process_Loopback";

    // audioclientactivationparams.h
    private const int ActivationTypeProcessLoopback = 1;
    private const int LoopbackIncludeTree = 0;
    private const short VtBlob = 65;

    // audioclient.h. AUTOCONVERTPCM lets Windows resample to 16 kHz mono.
    private const uint StreamFlags = 0x00020000u // LOOPBACK
        | 0x00040000u // EVENTCALLBACK
        | 0x80000000u // AUTOCONVERTPCM
        | 0x08000000u; // SRC_DEFAULT_QUALITY
    private const uint BufferFlagSilent = 2;
    private const long BufferDuration = 2000000; // 200 ms in 100 ns units

    private static readonly Guid AudioClientId = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    private static readonly Guid CaptureClientId = new Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317");

    [MTAThread]
    private static int Main(string[] args)
    {
        string name = null;
        int pid = 0;
        foreach (string arg in args)
        {
            if (arg.StartsWith("--name=", StringComparison.Ordinal)) name = arg.Substring(7);
            else if (arg.StartsWith("--pid=", StringComparison.Ordinal))
                int.TryParse(arg.Substring(6), NumberStyles.None, CultureInfo.InvariantCulture, out pid);
        }
        if (pid <= 0 && string.IsNullOrEmpty(name)) return Fail("args", "missing-target");

        int root = FindRoot(pid, name);
        if (root <= 0) return Fail("find", "not-running");

        var stop = new ManualResetEvent(false);
        var closed = new ManualResetEvent(false);
        WatchStdin(stop);
        WatchProcess(root, closed);

        try
        {
            return Capture(root, stop, closed);
        }
        catch (IOException)
        {
            // Nobody reads stdout any more, so there is nothing left to do.
            return 0;
        }
        catch (Exception error)
        {
            return Fail("capture", error.GetType().Name);
        }
    }

    private static int Capture(int pid, WaitHandle stop, WaitHandle closed)
    {
        IAudioClient client;
        int hr = Activate(pid, out client);
        if (hr < 0 || client == null) return Fail("activate", Hex(hr));

        IntPtr format = Marshal.AllocHGlobal(18);
        Marshal.WriteInt16(format, 0, 1); // WAVE_FORMAT_PCM
        Marshal.WriteInt16(format, 2, 1); // mono
        Marshal.WriteInt32(format, 4, SampleRate);
        Marshal.WriteInt32(format, 8, SampleRate * 2);
        Marshal.WriteInt16(format, 12, 2);
        Marshal.WriteInt16(format, 14, 16);
        Marshal.WriteInt16(format, 16, 0);

        hr = client.Initialize(0, StreamFlags, BufferDuration, 0, format, IntPtr.Zero);
        if (hr < 0) return Fail("initialize", Hex(hr));

        var ready = new AutoResetEvent(false);
        hr = client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
        if (hr < 0) return Fail("event", Hex(hr));

        object service;
        Guid captureId = CaptureClientId;
        hr = client.GetService(ref captureId, out service);
        if (hr < 0) return Fail("service", Hex(hr));
        var capture = (IAudioCaptureClient)service;

        hr = client.Start();
        if (hr < 0) return Fail("start", Hex(hr));
        Status("{\"event\":\"started\",\"pid\":" + pid.ToString(CultureInfo.InvariantCulture) + "}");

        Stream output = Console.OpenStandardOutput();
        var waits = new WaitHandle[] { stop, closed, ready };
        while (true)
        {
            int woke = WaitHandle.WaitAny(waits, 500);
            if (woke == 0)
            {
                client.Stop();
                output.Flush();
                return 0;
            }
            if (woke == 1)
            {
                Drain(capture, output);
                client.Stop();
                output.Flush();
                Status("{\"event\":\"ended\",\"reason\":\"app-closed\"}");
                return 0;
            }
            hr = Drain(capture, output);
            if (hr < 0) return Fail("read", Hex(hr));
        }
    }

    private static int Drain(IAudioCaptureClient capture, Stream output)
    {
        while (true)
        {
            uint waiting;
            int hr = capture.GetNextPacketSize(out waiting);
            if (hr < 0) return hr;
            if (waiting == 0) return 0;

            IntPtr data;
            uint frames, flags;
            ulong position, qpc;
            hr = capture.GetBuffer(out data, out frames, out flags, out position, out qpc);
            if (hr < 0) return hr;
            var bytes = new byte[frames * 2];
            // A silent buffer may hold old memory; its content must not be used.
            if ((flags & BufferFlagSilent) == 0 && data != IntPtr.Zero)
                Marshal.Copy(data, bytes, 0, bytes.Length);
            hr = capture.ReleaseBuffer(frames);
            output.Write(bytes, 0, bytes.Length);
            if (hr < 0) return hr;
        }
    }

    private static int Activate(int pid, out IAudioClient client)
    {
        client = null;
        // AUDIOCLIENT_ACTIVATION_PARAMS
        IntPtr settings = Marshal.AllocHGlobal(12);
        Marshal.WriteInt32(settings, 0, ActivationTypeProcessLoopback);
        Marshal.WriteInt32(settings, 4, pid);
        Marshal.WriteInt32(settings, 8, LoopbackIncludeTree);

        // PROPVARIANT holding a blob: type, byte count, pointer (64-bit layout).
        IntPtr variant = Marshal.AllocHGlobal(24);
        for (int i = 0; i < 24; i++) Marshal.WriteByte(variant, i, 0);
        Marshal.WriteInt16(variant, 0, VtBlob);
        Marshal.WriteInt32(variant, 8, 12);
        Marshal.WriteIntPtr(variant, 8 + IntPtr.Size, settings);

        var handler = new CompletionHandler();
        IActivateAudioInterfaceAsyncOperation operation;
        Guid clientId = AudioClientId;
        int hr;
        try
        {
            hr = ActivateAudioInterfaceAsync(LoopbackDevice, ref clientId, variant, handler, out operation);
        }
        catch (EntryPointNotFoundException)
        {
            return unchecked((int)0x80004001); // E_NOTIMPL: older than Windows 8
        }
        if (hr < 0) return hr;
        if (!handler.Done.WaitOne(5000)) return unchecked((int)0x800705B4); // timeout
        if (handler.Result < 0) return handler.Result;
        client = handler.Client as IAudioClient;
        return client == null ? unchecked((int)0x80004002) : 0;
    }

    /** The oldest process of the app, or 0 when it is not running. */
    private static int FindRoot(int pid, string name)
    {
        Dictionary<int, ProcessEntry> all = ListProcesses();
        if (pid <= 0)
        {
            string wanted = BaseName(name);
            var candidates = new List<int>();
            foreach (ProcessEntry entry in all.Values)
                if (string.Equals(entry.Name, wanted, StringComparison.OrdinalIgnoreCase)
                    && !HasParentOfSameName(entry, all))
                    candidates.Add(entry.Pid);
            // Two copies of an app are rare. The one with more children is the
            // one in use: a second start hands over to the first and exits.
            int best = 0, bestChildren = -1;
            foreach (int candidate in candidates)
            {
                int children = 0;
                foreach (ProcessEntry entry in all.Values)
                    if (entry.Parent == candidate) children++;
                if (children > bestChildren) { best = candidate; bestChildren = children; }
            }
            return best;
        }

        ProcessEntry current;
        if (!all.TryGetValue(pid, out current)) return 0;
        for (int depth = 0; depth < 16 && HasParentOfSameName(current, all); depth++)
            current = all[current.Parent];
        return current.Pid;
    }

    private static bool HasParentOfSameName(ProcessEntry entry, Dictionary<int, ProcessEntry> all)
    {
        ProcessEntry parent;
        return entry.Parent != entry.Pid
            && all.TryGetValue(entry.Parent, out parent)
            && string.Equals(parent.Name, entry.Name, StringComparison.OrdinalIgnoreCase);
    }

    private static string BaseName(string file)
    {
        return file.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
            ? file.Substring(0, file.Length - 4)
            : file;
    }

    private struct ProcessEntry
    {
        public int Pid;
        public int Parent;
        public string Name;
    }

    private static Dictionary<int, ProcessEntry> ListProcesses()
    {
        var found = new Dictionary<int, ProcessEntry>();
        IntPtr snapshot = CreateToolhelp32Snapshot(2 /* TH32CS_SNAPPROCESS */, 0);
        if (snapshot == new IntPtr(-1)) return found;
        try
        {
            var entry = new PROCESSENTRY32();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            for (bool more = Process32First(snapshot, ref entry); more; more = Process32Next(snapshot, ref entry))
            {
                found[(int)entry.th32ProcessID] = new ProcessEntry
                {
                    Pid = (int)entry.th32ProcessID,
                    Parent = (int)entry.th32ParentProcessID,
                    Name = BaseName(entry.szExeFile)
                };
            }
        }
        finally
        {
            CloseHandle(snapshot);
        }
        return found;
    }

    private static void WatchStdin(EventWaitHandle stop)
    {
        var thread = new Thread(delegate()
        {
            try
            {
                Stream input = Console.OpenStandardInput();
                var buffer = new byte[64];
                while (input.Read(buffer, 0, buffer.Length) > 0) { }
            }
            catch (IOException)
            {
                // A broken pipe means the same as a closed one.
            }
            stop.Set();
        });
        thread.IsBackground = true;
        thread.Start();
    }

    private static void WatchProcess(int pid, EventWaitHandle closed)
    {
        Process process;
        try
        {
            process = Process.GetProcessById(pid);
        }
        catch (ArgumentException)
        {
            closed.Set();
            return;
        }
        var thread = new Thread(delegate()
        {
            try
            {
                process.WaitForExit();
                closed.Set();
            }
            catch (Exception)
            {
                // Not allowed to wait on this process. Capture still works; the
                // app's end is then only seen as silence.
            }
        });
        thread.IsBackground = true;
        thread.Start();
    }

    private static int Fail(string step, string code)
    {
        Status("{\"event\":\"error\",\"step\":\"" + step + "\",\"code\":\"" + code + "\"}");
        return 1;
    }

    private static void Status(string line)
    {
        Console.Error.WriteLine(line);
        Console.Error.Flush();
    }

    private static string Hex(int hr)
    {
        return "0x" + hr.ToString("x8", CultureInfo.InvariantCulture);
    }

    /**
     * Windows calls back on a thread of its own choosing and refuses a handler
     * that is not free-threaded, which is what IAgileObject declares.
     */
    private sealed class CompletionHandler : IActivateAudioInterfaceCompletionHandler, IAgileObject
    {
        public readonly ManualResetEvent Done = new ManualResetEvent(false);
        public object Client;
        public int Result;

        public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
        {
            try
            {
                operation.GetActivateResult(out Result, out Client);
            }
            catch (Exception error)
            {
                Result = Marshal.GetHRForException(error);
            }
            Done.Set();
        }
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true)]
    private static extern int ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string deviceInterfacePath,
        ref Guid riid,
        IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler completionHandler,
        out IActivateAudioInterfaceAsyncOperation activationOperation);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32
    {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32FirstW")]
    private static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "Process32NextW")]
    private static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
}

[ComImport, Guid("94ea2b94-e9cc-49e0-c0ff-ee64ca8f5b90")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAgileObject
{
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IActivateAudioInterfaceAsyncOperation
{
    void GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
}

[ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IActivateAudioInterfaceCompletionHandler
{
    void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
}

[ComImport, Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioClient
{
    [PreserveSig] int Initialize(int shareMode, uint flags, long buffer, long period, IntPtr format, IntPtr session);
    [PreserveSig] int GetBufferSize(out uint frames);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint padding);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
    [PreserveSig] int GetMixFormat(out IntPtr format);
    [PreserveSig] int GetDevicePeriod(out long standard, out long minimum);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr handle);
    [PreserveSig] int GetService(ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48a0-A4DE-185C395CD317")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioCaptureClient
{
    [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong position, out ulong qpc);
    [PreserveSig] int ReleaseBuffer(uint frames);
    [PreserveSig] int GetNextPacketSize(out uint frames);
}
