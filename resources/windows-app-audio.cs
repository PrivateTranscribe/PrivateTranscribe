// One app's sound, for PrivateTranscribe's call transcripts.
//
// Writes what ONE app plays to stdout as raw 16 kHz mono 16-bit PCM. Windows
// makes that copy itself (WASAPI process loopback), so it does not matter which
// output device the app plays on, the app is not touched, and the user keeps
// hearing it as before.
//
// Usage:
//
//   windows-app-audio.exe --list --ignore=99   the apps that use sound now,
//                                              without the app of process 99
//   windows-app-audio.exe --pid=1234           the app that process belongs to
//
// An app such as Discord is several processes with the same name, and the one
// that plays the sound is not the one that started first. Both options climb to
// the oldest process of that name, and Windows then includes all its children.
// They also climb from a process that an app hands its sound to: Teams has a
// separate one for calls.
//
// Windows leaves sound that an app marks as a call (AudioCategory_Communications)
// out of that copy, and Microsoft Teams marks its sound so: the copy is silent
// while the app's own volume meter moves. The helper sees that and goes over to
// a copy of the output device the app plays on, with everything else on it.
//
// Status is one JSON object per line on stderr:
//
//   {"event":"started","pid":1234}
//   {"event":"whole-output"}     from here on it copies the output device
//   {"event":"error","step":"find","code":"not-running"}
//   {"event":"ended","reason":"app-closed"}
//
// The helper stops when its stdin closes, so it can never outlive the app that
// started it, and when the captured app exits. While the captured app is quiet
// it still writes silence at the normal rate, so the byte count on stdout is a
// clock.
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
using System.Text;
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
    private static readonly Guid SessionManagerId = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");

    // mmdeviceapi.h and audiosessiontypes.h
    private const int Render = 0;
    private const int Record = 1;
    private const int DeviceActive = 1;
    private const int AllContexts = 23; // CLSCTX_ALL
    private const int SessionActive = 1;

    // Windows' conversion leaves +-1 in silence.
    private const int SilencePeak = 1;
    // What the app's own volume meter shows when it plays something, 0 to 1.
    private const float PlayingLevel = 0.0005f;
    private const int LookEveryMs = 200;
    private const int FindSessionsEveryMs = 1000;
    private const int MissedLooks = 2;
    private const int LateMs = 100;

    [MTAThread]
    private static int Main(string[] args)
    {
        bool list = false;
        int pid = 0, ignore = 0;
        foreach (string arg in args)
        {
            if (arg == "--list") list = true;
            else if (arg.StartsWith("--ignore=", StringComparison.Ordinal)) ignore = ParsePid(arg.Substring(9));
            else if (arg.StartsWith("--pid=", StringComparison.Ordinal)) pid = ParsePid(arg.Substring(6));
        }
        if (list) return ListApps(ignore);
        if (pid <= 0) return Fail("args", "missing-target");

        int root = FindRoot(pid, ListProcesses());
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

    private static int ParsePid(string text)
    {
        int pid;
        return int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out pid) ? pid : 0;
    }

    /** A running copy of sound: of one app, or of the output device `Device`. */
    private sealed class Copy
    {
        public string Device;
        public IAudioClient Client;
        public IAudioCaptureClient Reader;
        public AutoResetEvent Ready;
    }

    private static int Capture(int root, WaitHandle stop, WaitHandle closed)
    {
        IAudioClient client;
        int hr = Activate(root, out client);
        if (hr < 0 || client == null) return Fail("activate", Hex(hr));
        Copy copy;
        string step = StartCopy(client, null, out copy, out hr);
        if (step != null) return Fail(step, Hex(hr));
        Status("{\"event\":\"started\",\"pid\":" + root.ToString(CultureInfo.InvariantCulture) + "}");

        Stream output = Console.OpenStandardOutput();
        var meters = new AppMeters(root);
        Stopwatch clock = Stopwatch.StartNew();
        long heardAt = 0, lookAt = LookEveryMs, samples = 0;
        int missed = 0;
        while (true)
        {
            int woke = WaitHandle.WaitAny(new WaitHandle[] { stop, closed, copy.Ready }, LateMs);
            if (woke == 0)
            {
                copy.Client.Stop();
                output.Flush();
                return 0;
            }
            bool heard;
            hr = Drain(copy.Reader, output, ref samples, out heard);
            if (woke == 1)
            {
                copy.Client.Stop();
                output.Flush();
                Status("{\"event\":\"ended\",\"reason\":\"app-closed\"}");
                return 0;
            }
            if (hr < 0) return Fail("read", Hex(hr));

            long now = clock.ElapsedMilliseconds;
            if (heard) heardAt = now;
            // An output device delivers nothing at all while nothing plays on it.
            long late = now * SampleRate / 1000 - samples;
            if (copy.Device != null && late > LateMs * SampleRate / 1000)
            {
                output.Write(new byte[late * 2], 0, (int)late * 2);
                samples += late;
            }

            if (now < lookAt) continue;
            lookAt = now + LookEveryMs;
            bool working = copy.Device == null && now - heardAt < LookEveryMs;
            string device = working ? null : meters.PlaysOn(copy.Device, now);
            if (device == null || device == copy.Device)
            {
                missed = 0;
                continue;
            }
            if (++missed < MissedLooks) continue;
            missed = 0;

            Copy next;
            if (OpenDevice(device, out client) < 0 || StartCopy(client, device, out next, out hr) != null)
                continue; // the copy that runs is no worse than none
            copy.Client.Stop();
            if (copy.Device == null) Status("{\"event\":\"whole-output\"}");
            copy = next;
            samples = now * SampleRate / 1000;
        }
    }

    /** Starts copying. Returns the step that failed, or null. */
    private static string StartCopy(IAudioClient client, string device, out Copy copy, out int hr)
    {
        copy = null;
        IntPtr format = Marshal.AllocHGlobal(18);
        Marshal.WriteInt16(format, 0, 1); // WAVE_FORMAT_PCM
        Marshal.WriteInt16(format, 2, 1); // mono
        Marshal.WriteInt32(format, 4, SampleRate);
        Marshal.WriteInt32(format, 8, SampleRate * 2);
        Marshal.WriteInt16(format, 12, 2);
        Marshal.WriteInt16(format, 14, 16);
        Marshal.WriteInt16(format, 16, 0);
        hr = client.Initialize(0, StreamFlags, BufferDuration, 0, format, IntPtr.Zero);
        Marshal.FreeHGlobal(format);
        if (hr < 0) return "initialize";

        var ready = new AutoResetEvent(false);
        hr = client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
        if (hr < 0) return "event";

        object service;
        Guid captureId = CaptureClientId;
        hr = client.GetService(ref captureId, out service);
        if (hr < 0) return "service";

        hr = client.Start();
        if (hr < 0) return "start";
        copy = new Copy { Device = device, Client = client, Reader = (IAudioCaptureClient)service, Ready = ready };
        return null;
    }

    private static int Drain(IAudioCaptureClient capture, Stream output, ref long samples, out bool heard)
    {
        heard = false;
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
            samples += frames;
            for (int i = 0; i < bytes.Length && !heard; i += 2)
                heard = Math.Abs((int)BitConverter.ToInt16(bytes, i)) > SilencePeak;
            if (hr < 0) return hr;
        }
    }

    // ------------------------------------------------------------ sound sessions

    private sealed class Session
    {
        public int Pid;
        public string Device;
        public bool Active;
        public IAudioMeterInformation Meter;
    }

    /** The volume meters Windows keeps for one app, on every output device. */
    private sealed class AppMeters
    {
        private readonly int root;
        private List<Session> sessions = new List<Session>();
        private long findAt;

        public AppMeters(int root)
        {
            this.root = root;
        }

        /** The device the app plays sound on now, `current` when that is one of them, or null. */
        public string PlaysOn(string current, long now)
        {
            if (now >= findAt)
            {
                findAt = now + FindSessionsEveryMs;
                Dictionary<int, ProcessEntry> all = ListProcesses();
                sessions = ReadSessions(Render).FindAll(delegate(Session session)
                {
                    return FindRoot(session.Pid, all) == root;
                });
            }
            string loudest = null;
            float top = PlayingLevel;
            foreach (Session session in sessions)
            {
                float peak;
                if (session.Meter == null || session.Meter.GetPeakValue(out peak) < 0 || peak < PlayingLevel)
                    continue;
                if (session.Device == current) return current;
                if (peak < top) continue;
                top = peak;
                loudest = session.Device;
            }
            return loudest;
        }
    }

    private static int OpenDevice(string id, out IAudioClient client)
    {
        client = null;
        IMMDevice device;
        int hr = ((IMMDeviceEnumerator)new MMDeviceEnumerator()).GetDevice(id, out device);
        if (hr < 0) return hr;
        object opened;
        Guid clientId = AudioClientId;
        hr = device.Activate(ref clientId, AllContexts, IntPtr.Zero, out opened);
        client = opened as IAudioClient;
        return hr < 0 || client != null ? hr : unchecked((int)0x80004002); // E_NOINTERFACE
    }

    /** Every app session on the devices that play (Render) or record (Record). */
    private static List<Session> ReadSessions(int flow)
    {
        var found = new List<Session>();
        IMMDeviceCollection devices;
        int count;
        var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
        if (enumerator.EnumAudioEndpoints(flow, DeviceActive, out devices) < 0 || devices.GetCount(out count) < 0)
            return found;
        for (int i = 0; i < count; i++)
        {
            IMMDevice device;
            string id;
            object opened;
            Guid managerId = SessionManagerId;
            IAudioSessionEnumerator sessions;
            int length;
            if (devices.Item(i, out device) < 0 || device.GetId(out id) < 0) continue;
            if (device.Activate(ref managerId, AllContexts, IntPtr.Zero, out opened) < 0) continue;
            if (((IAudioSessionManager2)opened).GetSessionEnumerator(out sessions) < 0) continue;
            if (sessions.GetCount(out length) < 0) continue;
            for (int j = 0; j < length; j++)
            {
                object session;
                int pid, state;
                if (sessions.GetSession(j, out session) < 0) continue;
                var control = session as IAudioSessionControl2;
                // Windows' own notification sounds belong to no app.
                if (control == null || control.IsSystemSoundsSession() == 0) continue;
                if (control.GetProcessId(out pid) < 0 || pid <= 0 || control.GetState(out state) < 0) continue;
                found.Add(new Session
                {
                    Pid = pid,
                    Device = id,
                    Active = state == SessionActive,
                    Meter = session as IAudioMeterInformation
                });
            }
        }
        return found;
    }

    private sealed class App
    {
        public readonly List<string> Processes = new List<string>();
        public bool OnMic;
        public bool Playing;
    }

    /** One JSON array of the apps that have sound open, on stdout. */
    private static int ListApps(int ignore)
    {
        Dictionary<int, ProcessEntry> all = ListProcesses();
        int own = FindRoot(ignore, all);
        var apps = new Dictionary<int, App>();
        foreach (int flow in new[] { Record, Render })
        {
            foreach (Session session in ReadSessions(flow))
            {
                int root = FindRoot(session.Pid, all);
                if (root == 0 || root == own) continue;
                App app;
                if (!apps.TryGetValue(root, out app)) apps[root] = app = new App();
                string name = Quote(all[session.Pid].Name);
                if (!app.Processes.Contains(name)) app.Processes.Add(name);
                if (flow == Record) app.OnMic |= session.Active;
                else app.Playing |= session.Active;
            }
        }
        var json = new StringBuilder("[");
        foreach (KeyValuePair<int, App> app in apps)
        {
            if (json.Length > 1) json.Append(',');
            json.Append("{\"pid\":").Append(app.Key.ToString(CultureInfo.InvariantCulture));
            json.Append(",\"name\":").Append(Quote(all[app.Key].Name));
            json.Append(",\"title\":").Append(Quote(TitleOf(app.Key)));
            json.Append(",\"processes\":[").Append(string.Join(",", app.Value.Processes)).Append(']');
            json.Append(",\"onMic\":").Append(app.Value.OnMic ? "true" : "false");
            json.Append(",\"playing\":").Append(app.Value.Playing ? "true" : "false").Append('}');
        }
        Console.Out.WriteLine(json.Append(']').ToString());
        return 0;
    }

    /** What the app's file calls itself, such as "Google Chrome", or "". */
    private static string TitleOf(int pid)
    {
        IntPtr process = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
        if (process == IntPtr.Zero) return "";
        try
        {
            var path = new StringBuilder(1024);
            int length = path.Capacity;
            if (!QueryFullProcessImageName(process, 0, path, ref length)) return "";
            return (FileVersionInfo.GetVersionInfo(path.ToString()).FileDescription ?? "").Trim();
        }
        catch (IOException)
        {
            return "";
        }
        finally
        {
            CloseHandle(process);
        }
    }

    private static string Quote(string text)
    {
        var json = new StringBuilder("\"");
        foreach (char c in text)
        {
            if (c == '"' || c == '\\') json.Append('\\').Append(c);
            else if (c < ' ' || c > '~') json.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
            else json.Append(c);
        }
        return json.Append('"').ToString();
    }

    // ------------------------------------------------------------------- the app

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

    // An app built on Edge's web view has its sound played by that, and Teams has
    // its calls in a process of their own.
    private static readonly string[] Hosted = { "msedgewebview2", "ms-teams_modulehost" };

    /** The oldest process of the app `pid` belongs to, or 0 when it is not running. */
    private static int FindRoot(int pid, Dictionary<int, ProcessEntry> all)
    {
        ProcessEntry current, parent;
        if (pid <= 0 || !all.TryGetValue(pid, out current)) return 0;
        for (int depth = 0; depth < 16; depth++)
        {
            if (current.Parent == current.Pid || !all.TryGetValue(current.Parent, out parent)) break;
            if (!SameName(current.Name, parent.Name)
                && Array.IndexOf(Hosted, current.Name.ToLowerInvariant()) < 0) break;
            current = parent;
        }
        return current.Pid;
    }

    private static bool SameName(string one, string other)
    {
        return string.Equals(one, other, StringComparison.OrdinalIgnoreCase);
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
    private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, EntryPoint = "QueryFullProcessImageNameW")]
    private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref int length);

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

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
internal class MMDeviceEnumerator
{
}

// In the interfaces below, methods after the last one used here are left out.

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceEnumerator
{
    [PreserveSig] int EnumAudioEndpoints(int flow, int states, out IMMDeviceCollection devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
    [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
}

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceCollection
{
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int Item(int index, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDevice
{
    [PreserveSig] int Activate(ref Guid iid, int context, IntPtr settings, [MarshalAs(UnmanagedType.IUnknown)] out object opened);
    [PreserveSig] int OpenPropertyStore(int access, out IntPtr store);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
}

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioSessionManager2
{
    [PreserveSig] int GetAudioSessionControl(IntPtr session, int flags, out IntPtr control);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr session, int flags, out IntPtr volume);
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioSessionEnumerator
{
    [PreserveSig] int GetCount(out int count);
    [PreserveSig] int GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
}

[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioSessionControl2
{
    [PreserveSig] int GetState(out int state);
    [PreserveSig] int GetDisplayName(out IntPtr name);
    [PreserveSig] int SetDisplayName(IntPtr name, IntPtr context);
    [PreserveSig] int GetIconPath(out IntPtr path);
    [PreserveSig] int SetIconPath(IntPtr path, IntPtr context);
    [PreserveSig] int GetGroupingParam(out Guid group);
    [PreserveSig] int SetGroupingParam(IntPtr group, IntPtr context);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr events);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr events);
    [PreserveSig] int GetSessionIdentifier(out IntPtr id);
    [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr id);
    [PreserveSig] int GetProcessId(out int pid);
    [PreserveSig] int IsSystemSoundsSession();
}

[ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064")]
[InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioMeterInformation
{
    [PreserveSig] int GetPeakValue(out float peak);
}
