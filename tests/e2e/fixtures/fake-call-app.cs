// A stand-in for the voice app in the call specs: plays one WAV file and exits
// when it is done or when its stdin closes.
//
// The spec compiles it into a temp folder under a name no real app has, and
// hands it a file that is already turned down to near silence, so a run is not
// heard on the developer's headset and never touches a real voice app.
//
//   pt-fake-call-app.exe --child <file.wav>
//
// --child plays from a second process of the same name, the way Discord does:
// the first one only waits. The helper has to find the first and hear the
// second.

using System;
using System.Diagnostics;
using System.Media;
using System.Threading;

internal static class FakeCallApp
{
    private static int Main(string[] args)
    {
        string file = args[args.Length - 1];
        if (args[0] == "--child")
        {
            var start = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "\"" + file + "\"");
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardInput = true;
            Process child = Process.Start(start);
            var reader = new Thread(delegate()
            {
                while (Console.In.Read() >= 0) { }
                child.StandardInput.Close();
            });
            reader.IsBackground = true;
            reader.Start();
            Console.WriteLine("{\"pid\":" + child.Id + "}");
            child.WaitForExit();
            return 0;
        }

        using (var player = new SoundPlayer(file))
        {
            player.Load();
            var playing = new Thread(player.PlaySync);
            playing.IsBackground = true;
            playing.Start();
            var stdin = new Thread(delegate()
            {
                while (Console.In.Read() >= 0) { }
                Environment.Exit(0);
            });
            stdin.IsBackground = true;
            stdin.Start();
            playing.Join();
        }
        return 0;
    }
}
