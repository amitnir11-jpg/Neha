using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class Uninstall {
    [STAThread]
    private static int Main(string[] args) {
        string local=Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string root=Path.GetFullPath(Path.Combine(local,"Perfect Daksh"));
        string marker=Path.Combine(root,".perfect-daksh-install");
        try {
            if(!File.Exists(marker)) throw new Exception("The registered Daksh installation could not be verified.");
            if(args.Length==2 && args[0]=="--remove") {
                int parent;
                if(!Int32.TryParse(args[1],out parent))return 1;
                try {using(var process=Process.GetProcessById(parent)){process.WaitForExit(15000);}}catch(ArgumentException){}
                string boundary=root+Path.DirectorySeparatorChar;
                foreach(var process in Process.GetProcessesByName("node")) {
                    try {if(process.MainModule.FileName.StartsWith(boundary,StringComparison.OrdinalIgnoreCase)){process.Kill();process.WaitForExit(10000);}}
                    catch(System.ComponentModel.Win32Exception){}catch(InvalidOperationException){}
                    finally{process.Dispose();}
                }
                string pointer=Path.Combine(root,"current-release.txt");
                string release=Path.GetFullPath(Path.Combine(root,File.ReadAllText(pointer).Trim()));
                if(!release.StartsWith(Path.Combine(root,"releases")+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new Exception("Invalid release path.");
                string pgctl=Path.Combine(release,"postgres","bin","pg_ctl.exe");
                var stop=new ProcessStartInfo(pgctl,"-D \""+Path.Combine(local,"Perfect Daksh Data","postgres")+"\" -m fast -w stop");
                stop.UseShellExecute=false;stop.CreateNoWindow=true;
                using(var process=Process.Start(stop)){if(!process.WaitForExit(30000))throw new Exception("Database is still shutting down. Retry uninstall.");}
                foreach(var folder in new[]{Environment.SpecialFolder.DesktopDirectory,Environment.SpecialFolder.Programs,Environment.SpecialFolder.Startup}) {
                    string shortcut=Path.Combine(Environment.GetFolderPath(folder),"Perfect Daksh.lnk");
                    if(File.Exists(shortcut))File.Delete(shortcut);
                }
                string browserShortcut=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs),"Perfect Daksh (Browser).lnk");
                if(File.Exists(browserShortcut))File.Delete(browserShortcut);
                // Fixed, verified per-user application path only. Customer data
                // lives in a separate sibling directory and is never deleted.
                if(root!=Path.GetFullPath(Path.Combine(local,"Perfect Daksh")) || !File.Exists(marker))throw new Exception("Uninstall boundary check failed.");
                for(int attempt=0;;attempt++) {
                    try{Directory.Delete(root,true);break;}
                    catch(IOException){if(attempt>=5)throw;Thread.Sleep(1000);}
                }
                Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\PerfectDaksh",false);
                MessageBox.Show("Daksh was uninstalled. Your local audit data and login settings were kept in:\n"+Path.Combine(local,"Perfect Daksh Data"),"Perfect Daksh");
                return 0;
            }
            if(MessageBox.Show("Uninstall Perfect Daksh?\n\nClose its desktop and browser windows first. The local server will stop.\nYour audit data, part master and login settings will be kept.","Perfect Daksh",MessageBoxButtons.OKCancel,MessageBoxIcon.Question)!=DialogResult.OK)return 0;
            string helper=Path.Combine(Path.GetTempPath(),"Daksh-Uninstall-"+Guid.NewGuid().ToString("N")+".exe");
            File.Copy(System.Reflection.Assembly.GetExecutingAssembly().Location,helper);
            var start=new ProcessStartInfo(helper,"--remove "+Process.GetCurrentProcess().Id);
            start.UseShellExecute=false;start.CreateNoWindow=true;
            Process.Start(start);
            return 0;
        }catch(Exception error){MessageBox.Show("Uninstall failed: "+error.Message,"Perfect Daksh",MessageBoxButtons.OK,MessageBoxIcon.Error);return 1;}
    }
}
