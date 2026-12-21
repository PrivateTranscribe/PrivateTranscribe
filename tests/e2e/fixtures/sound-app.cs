// A stand-in voice app that really plays a 16 kHz mono WAV file, for
// call-real-sound.spec.ts. It exits when the file is over or its stdin closes.
//
//   ms-teams.exe --child ms-teams_modulehost.exe 3 speech.wav
//   ms-teams_modulehost.exe 3 speech.wav
//
// --child plays from a second process and only waits itself, as Discord and
// Teams do. The number is the AUDIO_STREAM_CATEGORY: 0 is ordinary sound, and 3
// is a call (AudioCategory_Communications), which Windows leaves out of a copy of
// one app's sound.

using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

internal static class SoundApp
{
    private const int SampleRate = 16000;
    private const int WavHeader = 44;
    private const uint AutoConvert = 0x88000000u; // AUTOCONVERTPCM | SRC_DEFAULT_QUALITY
    private const long HalfASecond = 5000000;

    [MTAThread]
    private static int Main(string[] args)
    {
        if (args[0] == "--child") return RunChild(args[1], args[2], args[3]);
        OnStdinClosed(delegate { Environment.Exit(0); });
        Play(int.Parse(args[0]), File.ReadAllBytes(args[1]));
        return 0;
    }

    private static int RunChild(string executable, string category, string file)
    {
        var start = new ProcessStartInfo(executable, category + " \"" + file + "\"");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.RedirectStandardInput = true;
        Process child = Process.Start(start);
        OnStdinClosed(delegate { child.StandardInput.Close(); });
        child.WaitForExit();
        return 0;
    }

    private static void OnStdinClosed(Action then)
    {
        var reader = new Thread(delegate()
        {
            while (Console.In.Read() >= 0) { }
            then();
        });
        reader.IsBackground = true;
        reader.Start();
    }

    private static void Play(int category, byte[] wav)
    {
        IMMDevice device;
        Check(((IMMDeviceEnumerator)new MMDeviceEnumerator()).GetDefaultAudioEndpoint(0, 0, out device));
        object opened;
        Guid clientId = typeof(IAudioClient2).GUID;
        Check(device.Activate(ref clientId, 23 /* CLSCTX_ALL */, IntPtr.Zero, out opened));
        var client = (IAudioClient2)opened;

        // AudioClientProperties: size, offload, category, options.
        IntPtr properties = Marshal.AllocHGlobal(16);
        Marshal.WriteInt32(properties, 0, 16);
        Marshal.WriteInt32(properties, 4, 0);
        Marshal.WriteInt32(properties, 8, category);
        Marshal.WriteInt32(properties, 12, 0);
        Check(client.SetClientProperties(properties));

        IntPtr format = Marshal.AllocHGlobal(18);
        Marshal.WriteInt16(format, 0, 1); // WAVE_FORMAT_PCM
        Marshal.WriteInt16(format, 2, 1); // mono
        Marshal.WriteInt32(format, 4, SampleRate);
        Marshal.WriteInt32(format, 8, SampleRate * 2);
        Marshal.WriteInt16(format, 12, 2);
        Marshal.WriteInt16(format, 14, 16);
        Marshal.WriteInt16(format, 16, 0);
        Check(client.Initialize(0, AutoConvert, HalfASecond, 0, format, IntPtr.Zero));

        uint size, waiting;
        object service;
        Guid renderId = typeof(IAudioRenderClient).GUID;
        Check(client.GetBufferSize(out size));
        Check(client.GetService(ref renderId, out service));
        var render = (IAudioRenderClient)service;
        Check(client.Start());
        for (int at = WavHeader; at + 1 < wav.Length; Thread.Sleep(30))
        {
            Check(client.GetCurrentPadding(out waiting));
            int frames = (int)Math.Min(size - waiting, (wav.Length - at) / 2);
            if (frames == 0) continue;
            IntPtr data;
            Check(render.GetBuffer((uint)frames, out data));
            Marshal.Copy(wav, at, data, frames * 2);
            Check(render.ReleaseBuffer((uint)frames, 0));
            at += frames * 2;
        }
        Thread.Sleep(600); // what is still in the buffer
        client.Stop();
    }

    private static void Check(int hr)
    {
        if (hr < 0) Marshal.ThrowExceptionForHR(hr);
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator
    {
        [PreserveSig] int EnumAudioEndpoints(int flow, int states, out IntPtr devices);
        [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice
    {
        [PreserveSig] int Activate(ref Guid id, int context, IntPtr settings, [MarshalAs(UnmanagedType.IUnknown)] out object opened);
    }

    [ComImport, Guid("726778CD-F60A-4eda-82DE-E47610CD78AA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioClient2
    {
        [PreserveSig] int Initialize(int mode, uint flags, long buffer, long period, IntPtr format, IntPtr session);
        [PreserveSig] int GetBufferSize(out uint frames);
        [PreserveSig] int GetStreamLatency(out long latency);
        [PreserveSig] int GetCurrentPadding(out uint frames);
        [PreserveSig] int IsFormatSupported(int mode, IntPtr format, out IntPtr closest);
        [PreserveSig] int GetMixFormat(out IntPtr format);
        [PreserveSig] int GetDevicePeriod(out long usual, out long shortest);
        [PreserveSig] int Start();
        [PreserveSig] int Stop();
        [PreserveSig] int Reset();
        [PreserveSig] int SetEventHandle(IntPtr handle);
        [PreserveSig] int GetService(ref Guid id, [MarshalAs(UnmanagedType.IUnknown)] out object service);
        [PreserveSig] int IsOffloadCapable(int category, out int capable);
        [PreserveSig] int SetClientProperties(IntPtr properties);
    }

    [ComImport, Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioRenderClient
    {
        [PreserveSig] int GetBuffer(uint frames, out IntPtr data);
        [PreserveSig] int ReleaseBuffer(uint frames, uint flags);
    }
}
