using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using System.Threading;

internal static class PerfectDaksh {
    [STAThread]
    private static int Main(string[] args) {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string pointer = Path.Combine(root, "current-release.txt");
        if (File.Exists(pointer)) {
            string release = Path.GetFullPath(Path.Combine(root, File.ReadAllText(pointer).Trim()));
            string boundary = Path.GetFullPath(Path.Combine(root, "releases")) + Path.DirectorySeparatorChar;
            if (!release.StartsWith(boundary, StringComparison.OrdinalIgnoreCase) || !File.Exists(Path.Combine(release, ".installation-complete"))) {
                MessageBox.Show("The installed release is invalid. Run Setup again.", "Perfect Daksh");
                return 1;
            }
            root = release;
        }
        string node = Path.Combine(root, "runtime", "node.exe");
        string script = Path.Combine(root, "scripts", "installed-start.js");
        if (!File.Exists(node) || !File.Exists(script)) {
            MessageBox.Show("Installation files are missing. Run Perfect Daksh Setup again.", "Perfect Daksh");
            return 1;
        }
        try {
            var start = new ProcessStartInfo(node, "\"" + script + "\"");
            start.WorkingDirectory = root;
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.EnvironmentVariables["PERFECT_DAKSH_OPEN_MODE"] = Array.IndexOf(args, "--background") >= 0 ? "background" : "browser";
            using (var mutex = new Mutex(false, "Local\\PerfectDakshLaunch")) {
            bool acquired = false;
            try {
            try { acquired = mutex.WaitOne(250000); } catch (AbandonedMutexException) { acquired = true; }
            if (!acquired) return 1;
            using (var process = Process.Start(start)) {
                if (!process.WaitForExit(240000)) {
                    MessageBox.Show("Startup is taking longer than expected. Check the startup log in Perfect Daksh Data.", "Perfect Daksh");
                    return 1;
                }
                if (process.ExitCode != 0) {
                    string log = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "Perfect Daksh Data", "startup.log");
                    MessageBox.Show("Daksh could not start. See " + log, "Perfect Daksh");
                    return 1;
                }
            }
            } finally { if (acquired) mutex.ReleaseMutex(); }
            }
        } catch (Exception error) {
            MessageBox.Show(error.Message, "Perfect Daksh");
            return 1;
        }
        return 0;
    }
}
