using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;
using Microsoft.Win32;
using System.Drawing;

internal static class Setup {
    [STAThread]
    private static void Main(string[] args) {
        if (args.Length == 2 && args[0] == "--extract-only") {
            try { InstallPayload(args[1]); Environment.ExitCode = 0; }
            catch { Environment.ExitCode = 1; }
            return;
        }
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string installRoot = Path.Combine(local, "Perfect Daksh");
        bool silent = Array.IndexOf(args, "--silent") >= 0;
        bool startupEnabled = File.Exists(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Startup), "Perfect Daksh.lnk"));
        bool launchAfterInstall = true;
        bool existingData = File.Exists(Path.Combine(local, "Perfect Daksh Data", "settings.env"));
        if (!silent && !InstallOptions(installRoot, ref startupEnabled, ref launchAfterInstall)) return;
        try {
            string release = InstallPayload(installRoot);
            InstallVcRuntimeIfNeeded(Path.Combine(release, "prerequisites", "vcredist_x64.exe"));
            // The desktop launcher can still be waiting for the local server
            // after its browser opens. Stop only that installed launcher before
            // replacing it; this avoids an upgrade failure caused by its own
            // executable being locked.
            StopInstalledLauncherProcesses(installRoot);
            StopOlderInstalledNodeProcesses(installRoot);
            StopOlderInstalledPostgres(installRoot, local);
            string application = Path.Combine(installRoot, "PerfectDaksh.exe");
            CopyFileWithRetry(Path.Combine(release, "PerfectDaksh.exe"), application);
            CopyFileWithRetry(Path.Combine(release, "Uninstall.exe"), Path.Combine(installRoot, "Uninstall.exe"));
            File.WriteAllText(Path.Combine(installRoot, ".perfect-daksh-install"), "Perfect Daksh");
            string pointer = Path.Combine(installRoot, "current-release.txt");
            File.WriteAllText(pointer + ".tmp", Path.Combine("releases", Path.GetFileName(release)));
            if (File.Exists(pointer)) File.Replace(pointer + ".tmp", pointer, null);
            else File.Move(pointer + ".tmp", pointer);
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
            string startup = Environment.GetFolderPath(Environment.SpecialFolder.Startup);
            CreateShortcut(Path.Combine(desktop, "Perfect Daksh.lnk"), application, installRoot, "");
            CreateShortcut(Path.Combine(programs, "Perfect Daksh.lnk"), application, installRoot, "");
            CreateShortcut(Path.Combine(programs, "Perfect Daksh (Browser).lnk"), application, installRoot, "--browser");
            string startupShortcut = Path.Combine(startup, "Perfect Daksh.lnk");
            if (startupEnabled) CreateShortcut(startupShortcut, application, installRoot, "--background");
            else if (File.Exists(startupShortcut)) File.Delete(startupShortcut);
            RegisterUninstall(installRoot, release);
            // A complete release is embedded in every Setup file. Once its
            // pointer and launchers are in place, earlier payload folders are
            // redundant and can otherwise consume several GB after updates.
            // Customer data deliberately lives outside installRoot and is
            // never included in this cleanup.
            RemoveSupersededReleases(installRoot, release);
            if (!launchAfterInstall) return;
            var launch = new ProcessStartInfo(application, silent || Array.IndexOf(args, "--background") >= 0 ? "--background" : "");
            launch.UseShellExecute = false;
            launch.CreateNoWindow = true;
            using (var launcher = Process.Start(launch)) {
                if (!launcher.WaitForExit(245000) || launcher.ExitCode != 0)
                    throw new Exception("The application did not start. " + LastStartupError(local));
            }
            if (silent) return;
            if (existingData) {
                MessageBox.Show("Perfect Daksh was updated. Your existing login and audit data are preserved.\n\nDesktop: company-logo shortcut\nBrowser: https://127.0.0.1:3444/", "Perfect Daksh", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            string settings = Path.Combine(local, "Perfect Daksh Data", "settings.env");
            string adminPassword = "";
            foreach (string line in File.ReadAllLines(settings)) {
                if (line.StartsWith("ADMIN_PASSWORD=", StringComparison.Ordinal))
                    adminPassword = line.Substring("ADMIN_PASSWORD=".Length);
            }
            MessageBox.Show("Perfect Daksh is ready at https://127.0.0.1:3444/\n\n" +
                "First login: admin\nPassword: " + adminPassword + "\n\n" +
                "Save this password and change it after signing in. The desktop shortcut opens the app later.",
                "Perfect Daksh Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
        } catch (Exception error) {
            Environment.ExitCode = 1;
            if (silent) {
                Directory.CreateDirectory(Path.Combine(local, "Perfect Daksh Data"));
                File.AppendAllText(Path.Combine(local, "Perfect Daksh Data", "update-install.log"), DateTime.UtcNow.ToString("o") + " " + error + Environment.NewLine);
                return;
            }
            MessageBox.Show("Installation failed: " + error.Message, "Perfect Daksh Setup",
                MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static bool InstallOptions(string destination, ref bool startup, ref bool launch) {
        using (var form = new Form()) {
            form.Text = "Perfect Daksh Setup";
            form.ClientSize = new Size(520, 275);
            form.StartPosition = FormStartPosition.CenterScreen;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = false; form.MinimizeBox = false;
            form.Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
            var logo = new PictureBox { Left=22, Top=24, Width=48, Height=48, Image=form.Icon.ToBitmap(), SizeMode=PictureBoxSizeMode.Zoom };
            var title = new Label { Left=85, Top=22, Width=410, Height=30, Text="Daksh Inventory Solution", Font=new Font("Segoe UI",16,FontStyle.Bold) };
            var detail = new Label { Left=85, Top=58, Width=410, Height=62, Text="Desktop + Browser\nOne backend and database. Existing data is preserved.\n"+destination };
            var start = new CheckBox { Left=24, Top=135, Width=470, Text="Start Daksh with Windows (background)", Checked=startup };
            var open = new CheckBox { Left=24, Top=169, Width=470, Text="Open the application in the browser after installation", Checked=true };
            var install = new Button { Left=290, Top=220, Width=100, Text="Install", DialogResult=DialogResult.OK };
            var cancel = new Button { Left=400, Top=220, Width=95, Text="Cancel", DialogResult=DialogResult.Cancel };
            form.Controls.AddRange(new Control[]{logo,title,detail,start,open,install,cancel});
            form.AcceptButton=install; form.CancelButton=cancel;
            if(form.ShowDialog()!=DialogResult.OK)return false;
            startup=start.Checked;launch=open.Checked;return true;
        }
    }

    private static void RegisterUninstall(string root, string release) {
        using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\PerfectDaksh")) {
            key.SetValue("DisplayName", "Daksh Inventory Solution");
            key.SetValue("Publisher", "Daksh Inventory");
            key.SetValue("InstallLocation", root);
            key.SetValue("DisplayIcon", Path.Combine(root,"PerfectDaksh.exe"));
            key.SetValue("UninstallString", "\""+Path.Combine(root,"Uninstall.exe")+"\"");
            key.SetValue("DisplayVersion", Application.ProductVersion);
            key.SetValue("NoModify", 1, RegistryValueKind.DWord);
            key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
    }

    private static string LastStartupError(string local) {
        string log = Path.Combine(local, "Perfect Daksh Data", "startup.log");
        if (File.Exists(log)) {
            string[] lines = File.ReadAllLines(log);
            for (int i = lines.Length - 1; i >= 0; i--) {
                int position = lines[i].IndexOf(" Error: ", StringComparison.Ordinal);
                if (position >= 0) return lines[i].Substring(position + 8);
            }
        }
        return "See startup.log in Perfect Daksh Data.";
    }

    private static string InstallPayload(string installRoot) {
        string releaseId = PayloadId();
        string release = Path.Combine(installRoot, "releases", releaseId);
        string marker = Path.Combine(release, ".installation-complete");
        if (Directory.Exists(release) && !File.Exists(marker)) {
            release = Path.Combine(installRoot, "releases", releaseId + "-repair-" + DateTime.UtcNow.Ticks);
            marker = Path.Combine(release, ".installation-complete");
        }
        if (!File.Exists(marker)) {
            Directory.CreateDirectory(release);
            ExtractPayload(release);
            File.WriteAllText(marker, releaseId);
        }
        return release;
    }

    private static void RemoveSupersededReleases(string installRoot, string currentRelease) {
        string releasesRoot = Path.GetFullPath(Path.Combine(installRoot, "releases"));
        string boundary = releasesRoot.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar;
        string current = Path.GetFullPath(currentRelease).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (!Directory.Exists(releasesRoot) || !current.StartsWith(boundary, StringComparison.OrdinalIgnoreCase)) return;

        foreach (string release in Directory.GetDirectories(releasesRoot)) {
            string candidate = Path.GetFullPath(release).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (!candidate.StartsWith(boundary, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(candidate, current, StringComparison.OrdinalIgnoreCase)) continue;
            try {
                Directory.Delete(candidate, true);
            } catch (IOException) {
                // A locked old payload is harmless and will be retried by the
                // next upgrade; never fail a successful installation for it.
            } catch (UnauthorizedAccessException) {
                // Same safe retry behaviour when another Windows process is
                // temporarily still releasing an old file.
            }
        }
    }

    private static string PayloadId() {
        using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("Payload")) {
            if (payload == null) throw new Exception("The installer payload is missing.");
            using (var sha = SHA256.Create()) {
                return BitConverter.ToString(sha.ComputeHash(payload)).Replace("-", "").Substring(0, 16);
            }
        }
    }

    private static void ExtractPayload(string release) {
        using (var payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("Payload")) {
            if (payload == null) throw new Exception("The installer payload is missing.");
            using (var archive = new ZipArchive(payload, ZipArchiveMode.Read)) {
                string boundary = Path.GetFullPath(release) + Path.DirectorySeparatorChar;
                foreach (var entry in archive.Entries) {
                    string destination = Path.GetFullPath(Path.Combine(release, entry.FullName.Replace('/', '\\')));
                    if (!destination.StartsWith(boundary, StringComparison.OrdinalIgnoreCase))
                        throw new Exception("Invalid file path in installer payload.");
                    if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\")) {
                        Directory.CreateDirectory(destination);
                        continue;
                    }
                    Directory.CreateDirectory(Path.GetDirectoryName(destination));
                    using (var input = entry.Open())
                    using (var output = new FileStream(destination, FileMode.CreateNew, FileAccess.Write))
                        input.CopyTo(output);
                }
            }
        }
    }

    private static void StopOlderInstalledNodeProcesses(string installRoot) {
        string boundary = Path.GetFullPath(installRoot) + Path.DirectorySeparatorChar;
        foreach (var process in Process.GetProcessesByName("node")) {
            try {
                string executable = process.MainModule.FileName;
                if (executable.StartsWith(boundary, StringComparison.OrdinalIgnoreCase)) {
                    process.Kill();
                    process.WaitForExit(10000);
                }
            } catch (System.ComponentModel.Win32Exception) {
                // Processes belonging to other users are outside this install.
            } catch (InvalidOperationException) {
                // A process can exit while the installer is inspecting it.
            } finally {
                process.Dispose();
            }
        }
    }

    private static void StopInstalledLauncherProcesses(string installRoot) {
        string expected = Path.GetFullPath(Path.Combine(installRoot, "PerfectDaksh.exe"));
        foreach (var process in Process.GetProcessesByName("PerfectDaksh")) {
            try {
                string executable = Path.GetFullPath(process.MainModule.FileName);
                if (!string.Equals(executable, expected, StringComparison.OrdinalIgnoreCase)) continue;
                process.Kill();
                process.WaitForExit(15000);
            } catch (System.ComponentModel.Win32Exception) {
                // A process owned by another user is not part of this install.
            } catch (InvalidOperationException) {
                // The process exited between discovery and inspection.
            } finally {
                process.Dispose();
            }
        }
    }

    private static void CopyFileWithRetry(string source, string destination) {
        Exception last = null;
        for (int attempt = 0; attempt < 12; attempt++) {
            try {
                File.Copy(source, destination, true);
                return;
            } catch (IOException error) {
                last = error;
                System.Threading.Thread.Sleep(500);
            } catch (UnauthorizedAccessException error) {
                last = error;
                System.Threading.Thread.Sleep(500);
            }
        }
        throw new IOException("Could not replace " + destination + " after closing Daksh.", last);
    }

    private static void StopOlderInstalledPostgres(string installRoot, string local) {
        string pointer = Path.Combine(installRoot, "current-release.txt");
        if (!File.Exists(pointer)) return;
        string releasesRoot = Path.GetFullPath(Path.Combine(installRoot, "releases"));
        string boundary = releasesRoot + Path.DirectorySeparatorChar;
        string release = Path.GetFullPath(Path.Combine(installRoot, File.ReadAllText(pointer).Trim()));
        if (!release.StartsWith(boundary, StringComparison.OrdinalIgnoreCase))
            throw new Exception("The installed release path is invalid.");
        string pgCtl = Path.Combine(release, "postgres", "bin", "pg_ctl.exe");
        string data = Path.Combine(local, "Perfect Daksh Data", "postgres");
        if (!File.Exists(pgCtl) || !Directory.Exists(data)) return;

        var status = new ProcessStartInfo(pgCtl, "-D \"" + data + "\" status");
        status.UseShellExecute = false;
        status.CreateNoWindow = true;
        using (var process = Process.Start(status)) {
            if (!process.WaitForExit(30000)) throw new Exception("The existing Daksh database did not report its status.");
            if (process.ExitCode != 0) return;
        }

        var stop = new ProcessStartInfo(pgCtl, "-D \"" + data + "\" -m fast -w stop");
        stop.UseShellExecute = false;
        stop.CreateNoWindow = true;
        using (var process = Process.Start(stop)) {
            if (!process.WaitForExit(90000) || process.ExitCode != 0)
                throw new Exception("The existing Daksh database did not stop safely. Close Daksh and run Setup again.");
        }
    }

    private static void InstallVcRuntimeIfNeeded(string installer) {
        using (var root = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64))
        using (var key = root.OpenSubKey(@"SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64")) {
            if (key != null && Convert.ToInt32(key.GetValue("Installed", 0)) == 1) return;
        }
        var start = new ProcessStartInfo(installer, "/install /quiet /norestart");
        start.UseShellExecute = true;
        start.Verb = "runas";
        using (var process = Process.Start(start)) {
            process.WaitForExit();
            if (process.ExitCode != 0 && process.ExitCode != 3010)
                throw new Exception("Visual C++ runtime installation failed with code " + process.ExitCode + ".");
        }
    }

    private static void CreateShortcut(string filename, string target, string workingDirectory, string arguments) {
        var type = Type.GetTypeFromProgID("WScript.Shell");
        if (type == null) throw new Exception("Windows shortcut support is unavailable.");
        var shell = Activator.CreateInstance(type);
        var shortcut = type.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { filename });
        var shortcutType = shortcut.GetType();
        shortcutType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { target });
        shortcutType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workingDirectory });
        shortcutType.InvokeMember("Arguments", BindingFlags.SetProperty, null, shortcut, new object[] { arguments });
        shortcutType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { target + ",0" });
        shortcutType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Open Perfect Daksh" });
        shortcutType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
    }
}
