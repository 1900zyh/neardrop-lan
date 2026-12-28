using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;

using System.Reflection;
using System.Security.Cryptography;

using System.Text;

using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;


[assembly: AssemblyTitle("NearDrop")]
[assembly: AssemblyDescription("NearDrop portable Windows launcher")]
[assembly: AssemblyProduct("NearDrop")]
[assembly: AssemblyVersion("@@ASSEMBLY_VERSION@@")]
[assembly: AssemblyFileVersion("@@ASSEMBLY_VERSION@@")]

internal static class NearDropLauncher
{
    private const string PayloadHash = "@@PAYLOAD_SHA256@@";
    private const string AppVersion = "@@APP_VERSION@@";
    private const string NodeVersion = "@@NODE_VERSION@@";
    private static bool noDialog;

    [STAThread]
    private static int Main(string[] args)
    {
        // A WinExe can have redirected handles without an attached console.
        // SetOutputCP may fail there, so set the writers' encoding explicitly.
        try
        {
            StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            output.AutoFlush = true;
            Console.SetOut(output);
            StreamWriter errors = new StreamWriter(Console.OpenStandardError(), new UTF8Encoding(false));
            errors.AutoFlush = true;
            Console.SetError(errors);
        }
        catch (IOException) { }
        noDialog = Array.Exists(args, delegate(string arg) { return arg == "--no-dialog"; });
        try
        {
            bool stop = false, browser = true, tray = true, extractOnly = false;
            foreach (string arg in args)
            {
                switch (arg)
                {
                    case "--stop": stop = true; break;
                    case "--no-browser": browser = false; break;
                    case "--no-tray": tray = false; break;
                    case "--no-dialog": break;
                    case "--extract-only": extractOnly = true; break;
                    case "--version":
                        Console.WriteLine("NearDrop " + AppVersion + " (Windows x64; Node.js " + NodeVersion + ")");
                        return 0;
                    case "--help":
                        string help = "NearDrop " + AppVersion + "\r\n\r\n"
                            + "Double-click to start and open the local management page.\r\n"
                            + "Right-click the NearDrop icon to repair phone access or quit.\r\n"
                            + "--stop          Stop this user's verified NearDrop instance.\r\n"
                            + "--no-browser    Start without opening a browser.\r\n"
                            + "--no-tray       Start without a notification-area icon.\r\n"
                            + "--no-dialog     Write errors to stderr instead of a dialog.\r\n"
                            + "--extract-only  Prepare the bundled runtime without starting.\r\n"
                            + "--version       Print the bundled application/runtime version.\r\n\r\n"
                            + "PORT and DATA_DIR override the port and data directory.";
                        Console.WriteLine(help);
                        if (!noDialog) MessageBox.Show(help, "NearDrop", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return 0;
                    default: throw new ArgumentException("Unknown argument: " + arg + " (use --help).");
                }
            }
            string runtime = PrepareRuntime();
            if (extractOnly) { Console.WriteLine(runtime); return 0; }
            if (stop) { Console.Write(RunNode(runtime,"--stop")); return 0; }
            string result = RunNode(runtime, browser ? "--background --open" : "--background");
            Console.Write(result);
            if (tray) RunTray(Int32.Parse(result.Trim().Split('\n')[0]), runtime);
            return 0;
        }
        catch (Exception error)
        {
            ReportFailure(error);
            return 1;
        }
    }

    private static void RunTray(int serviceId, string runtime)
    {
        if (serviceId <= 0) throw new IOException("无法确认快船服务的进程号。");
        Process service;
        try { service = Process.GetProcessById(serviceId); }
        catch (ArgumentException) { return; }
        using (service)
        using (Mutex owner = new Mutex(false, @"Local\NearDropTray-" + serviceId.ToString(CultureInfo.InvariantCulture)))
        {
            bool owns;
            try { owns = owner.WaitOne(0); }
            catch (AbandonedMutexException) { owns = true; }
            if (!owns) return;
            try
            {
                if (service.HasExited) return;
                Application.EnableVisualStyles();
                using (ApplicationContext context = new ApplicationContext())
                using (Icon icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
                using (ContextMenuStrip menu = new ContextMenuStrip())
                using (NotifyIcon tray = new NotifyIcon())
                using (System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer())
                {
                    ConfigureTray(context, service, runtime, menu, tray, timer);
                    tray.Icon = icon;
                    tray.Visible = true;
                    timer.Start();
                    Application.Run(context);
                }
            }
            finally { owner.ReleaseMutex(); }
        }
    }

    private static void ConfigureTray(ApplicationContext context, Process service, string runtime,
        ContextMenuStrip menu, NotifyIcon tray, System.Windows.Forms.Timer timer)
    {
        string target = " --expect-pid=" + service.Id.ToString(CultureInfo.InvariantCulture);
        bool stopping = false;
        ToolStripItem open = menu.Items.Add("打开快船");
        ToolStripItem repair = menu.Items.Add("修复手机连接…");
        ToolStripItem quit = menu.Items.Add("退出快船");
        EventHandler show = async delegate
        {
            if (stopping || !open.Enabled || service.HasExited) return;
            open.Enabled = false;
            try { await Task.Run(delegate { return RunNode(runtime, "--background --open" + target); }); }
            catch (Exception error) { if (!stopping && !service.HasExited) ReportFailure(error); }
            finally { if (!stopping) open.Enabled = true; }
        };
        open.Click += show;
        tray.DoubleClick += show;
        repair.Click += async delegate
        {
            if (stopping || !repair.Enabled || service.HasExited) return;
            if (MessageBox.Show("仅在可信网络中使用。快船将检查防火墙，必要时允许同一子网的设备通过 Wi-Fi 或网线连接当前端口。\r\n\r\n是否继续？",
                "修复手机连接", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            if (service.HasExited) return;
            repair.Enabled = quit.Enabled = false;
            repair.Text = "正在检查连接…";
            try
            {
                await Task.Run(delegate { RepairNetwork(runtime, service.Id); });
                if (!service.HasExited) MessageBox.Show("防火墙规则已就绪。请让手机连接同一网络，再扫描快船页面上的二维码。",
                    "修复手机连接", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            catch (Exception error) { if (!service.HasExited) ReportFailure(error); }
            finally
            {
                repair.Text = "修复手机连接…";
                repair.Enabled = quit.Enabled = true;
            }
        };
        quit.Click += async delegate
        {
            if (stopping || !quit.Enabled) return;
            stopping = true;
            open.Enabled = repair.Enabled = quit.Enabled = false;
            quit.Text = "正在关闭服务…";
            tray.Text = "快船 · 正在关闭服务…";
            try
            {
                await Task.Run(new Action(delegate {
                    if (service.HasExited) return;
                    RunNode(runtime, "--stop" + target);
                    if (!service.WaitForExit(10000)) throw new IOException("快船服务尚未退出，请稍后重试。");
                }));
                context.ExitThread();
            }
            catch (Exception error)
            {
                if (service.HasExited) { context.ExitThread(); return; }
                stopping = false;
                quit.Text = "退出快船";
                tray.Text = "快船 · 邻传 NearDrop";
                open.Enabled = repair.Enabled = quit.Enabled = true;
                ReportFailure(error);
            }
        };
        tray.Text = "快船 · 邻传 NearDrop";
        tray.ContextMenuStrip = menu;
        timer.Interval = 1000;
        timer.Tick += delegate { if (!stopping && service.HasExited) context.ExitThread(); };
    }
    private static void ReportFailure(Exception error)
    {
        string log = WriteFailure(error.ToString());
        string message = "NearDrop 未能完成操作。\r\n\r\n" + error.Message + "\r\n\r\n日志：" + log;
        Console.Error.WriteLine(message);
        if (!noDialog) MessageBox.Show(message, "NearDrop", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    private static string PrepareRuntime()
    {
        string root = Environment.GetEnvironmentVariable("NEARDROP_RUNTIME_DIR");
        if (String.IsNullOrWhiteSpace(root))
            root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NearDrop", "Runtime");
        root = Path.GetFullPath(root);
        Directory.CreateDirectory(root);
        RejectReparsePoints(root);
        string destination = Path.Combine(root, PayloadHash.Substring(0, 24));
        using (Mutex mutex = new Mutex(false, "Local\\NearDropExtract-" + PayloadHash))
        {
            bool owns = false;
            try
            {
                try { owns = mutex.WaitOne(90000); }
                catch (AbandonedMutexException) { owns = true; }
                if (!owns) throw new IOException("Another NearDrop copy is still preparing its runtime. Please retry shortly.");
                if (VerifyRuntime(destination)) return destination;
                if (Directory.Exists(destination))
                {
                    RejectReparsePoints(destination);
                    // Keep a damaged cache for inspection rather than deleting user files.
                    Directory.Move(destination, destination + ".invalid-" + Guid.NewGuid().ToString("N"));
                }
                string staging = destination + ".tmp-" + Guid.NewGuid().ToString("N");
                Directory.CreateDirectory(staging);
                try
                {
                    using (Stream payload = Assembly.GetExecutingAssembly().GetManifestResourceStream("NearDrop.Payload.zip"))
                    {
                        if (payload == null || Hash(payload) != PayloadHash) throw new InvalidDataException("The embedded NearDrop payload is damaged. Please rebuild or copy the EXE again.");
                        payload.Position = 0;
                        using (ZipArchive archive = new ZipArchive(payload, ZipArchiveMode.Read))
                        {
                            foreach (ZipArchiveEntry entry in archive.Entries)
                            {
                                string output = SafeChild(staging, entry.FullName);
                                if (entry.FullName.EndsWith("/", StringComparison.Ordinal)) { Directory.CreateDirectory(output); continue; }
                                Directory.CreateDirectory(Path.GetDirectoryName(output));
                                using (Stream input = entry.Open())
                                using (FileStream file = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None)) input.CopyTo(file);
                            }
                        }
                    }
                    if (!VerifyRuntime(staging)) throw new InvalidDataException("The extracted NearDrop files failed verification.");
                    Directory.Move(staging, destination);
                }
                finally
                {
                    if (Directory.Exists(staging)) Directory.Delete(staging, true);
                }
                return destination;
            }
            finally { if (owns) mutex.ReleaseMutex(); }
        }
    }

    private static bool VerifyRuntime(string directory)
    {
        if (!Directory.Exists(directory)) return false;
        RejectReparsePoints(directory);
        string manifestPath = Path.Combine(directory, "bundle-manifest.txt");
        if (!File.Exists(manifestPath)) return false;
        // The expected manifest is a separate compiled resource, never trusted from the cache.
        using (Stream embedded = Assembly.GetExecutingAssembly().GetManifestResourceStream("NearDrop.Manifest.txt"))
        using (StreamReader reader = new StreamReader(embedded, Encoding.UTF8))
        {
            string expected = reader.ReadToEnd();
            if (!String.Equals(File.ReadAllText(manifestPath, Encoding.UTF8), expected, StringComparison.Ordinal)) return false;
            foreach (string line in expected.Split(new char[] { '\n' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string[] parts = line.TrimEnd('\r').Split('\t');
                if (parts.Length != 3) throw new InvalidDataException("The bundled manifest is invalid.");
                string file = SafeChild(directory, parts[2]);
                if (!File.Exists(file)) return false;
                RejectReparsePoints(file);
                if (new FileInfo(file).Length != Int64.Parse(parts[1], CultureInfo.InvariantCulture)) return false;
                using (FileStream stream = File.OpenRead(file)) if (Hash(stream) != parts[0]) return false;
            }
        }
        return true;
    }

    private static string SafeChild(string root, string relative)
    {
        if (String.IsNullOrWhiteSpace(relative) || Path.IsPathRooted(relative) || relative.IndexOf(':') >= 0 || relative.IndexOf('\\') >= 0)
            throw new InvalidDataException("Unsafe path in the bundled runtime.");
        string result = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
        if (!result.StartsWith(Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("The bundled runtime path escapes its directory.");
        return result;
    }

    private static void RejectReparsePoints(string path)
    {
        for (string current = Path.GetFullPath(path); !String.IsNullOrEmpty(current); current = Path.GetDirectoryName(current))
            if ((File.Exists(current) || Directory.Exists(current)) && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("The NearDrop runtime path cannot contain a symbolic link or junction: " + current);
    }

    private static string Hash(Stream stream)
    {
        using (SHA256 hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    private static string RunNode(string runtime, string args)
    {
        ProcessStartInfo info = new ProcessStartInfo(Path.Combine(runtime,"runtime","node.exe"),"server.js " + args);
        return RunHidden(info, runtime, 45000);
    }

    private static void RepairNetwork(string runtime, int serviceId)
    {
        string script = Path.Combine(runtime, "scripts", "repair-network.ps1");
        string shell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
        // Keep the verified script read-only while PowerShell and its optional UAC child use it.
        using (var guard = new FileStream(script, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (!VerifyRuntime(runtime)) throw new InvalidDataException("快船组件校验失败，请退出后重新打开快船。");
            string args = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + script
                + "\" -Repair -ExpectedPid " + serviceId.ToString(CultureInfo.InvariantCulture);
            RunHidden(new ProcessStartInfo(shell, args), runtime, 120000);
        }
    }

    private static string RunHidden(ProcessStartInfo info, string runtime, int timeout)
    {
        info.WorkingDirectory = runtime;
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        info.WindowStyle = ProcessWindowStyle.Hidden;
        info.RedirectStandardOutput = true;
        info.RedirectStandardError = true;
        info.StandardOutputEncoding = info.StandardErrorEncoding = new UTF8Encoding(false);
        using (Process process = Process.Start(info))
        {
            var output = process.StandardOutput.ReadToEndAsync();
            var errors = process.StandardError.ReadToEndAsync();
            if (!process.WaitForExit(timeout))
            {
                try { process.Kill(); } catch { }
                throw new TimeoutException("快船操作超时，请稍后重试。");
            }
            // A detached descendant may inherit a pipe writer after PowerShell exits.
            // Never wait for its lifetime just to collect the launcher's diagnostics.
            try { System.Threading.Tasks.Task.WaitAll(new System.Threading.Tasks.Task[] { output, errors }, 500); } catch (AggregateException) { }
            string stdout = output.Status == System.Threading.Tasks.TaskStatus.RanToCompletion ? output.Result : "";
            string stderr = errors.Status == System.Threading.Tasks.TaskStatus.RanToCompletion ? errors.Result : "";
            if (process.ExitCode != 0)
            {
                string detail = (stderr + "\r\n" + stdout).Trim();
                if (detail.Length > 4000) detail = detail.Substring(detail.Length - 4000);
                throw new IOException(String.IsNullOrWhiteSpace(detail) ? "The NearDrop launcher exited with code " + process.ExitCode + "." : detail);
            }
            return stdout;
        }
    }

    private static string WriteFailure(string message)
    {
        try
        {
            string data = Environment.GetEnvironmentVariable("DATA_DIR");
            if (String.IsNullOrWhiteSpace(data)) data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NearDrop");
            Directory.CreateDirectory(data);
            string file = Path.Combine(data, "exe-launcher.log");
            File.AppendAllText(file, "[" + DateTimeOffset.Now.ToString("o") + "] " + message + Environment.NewLine, Encoding.UTF8);
            return file;
        }
        catch { return "Unable to write the launcher log."; }
    }
}


