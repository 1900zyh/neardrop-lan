// Exercise the menu in the compiled application with a real local service.
using System;
using System.IO;
using System.Diagnostics;
using System.Windows.Forms;
using System.Reflection;
using System.Net;
using System.Net.Sockets;
using System.Threading.Tasks;

internal class TrayTest
{
    [STAThread]
    public static int Main(string[] args)
    {
        var launcher = Assembly.LoadFile(Path.GetFullPath(args[0])).GetType("NearDropLauncher", true);
        var setup = launcher.GetMethod("ConfigureTray", BindingFlags.Static | BindingFlags.NonPublic);
        launcher.GetField("noDialog", BindingFlags.Static | BindingFlags.NonPublic).SetValue(null, true);
        int pid = Int32.Parse(args[2]);
        int port = Int32.Parse(args[3]);
        bool invoked = false;
        bool timedOut = false;
        Application.EnableVisualStyles();
        using (var service = Process.GetProcessById(pid))
        using (var context = new ApplicationContext())
        using (var tray = new NotifyIcon())
        using (var menu = new ContextMenuStrip())
        using (var timer = new Timer())
        using (var limit = new Timer { Interval = 30000 })
        {
            setup.Invoke(null, new object[] { context, service, args[1], menu, tray, timer });
            if (menu.Items.Count != 3 || menu.Items[1].Text != "修复手机连接…" || menu.Items[2].Text != "退出快船" || service.HasExited) return 2;
            Console.WriteLine("Menu: " + menu.Items[0].Text + " / " + menu.Items[1].Text + " / " + menu.Items[2].Text);
            bool controlsDisabled = false;
            limit.Tick += delegate { timedOut = true; context.ExitThread(); };
            Application.Idle += delegate {
                if (invoked) return;
                invoked = true;
                menu.Items[2].PerformClick();
                controlsDisabled = !menu.Items[0].Enabled && !menu.Items[1].Enabled && !menu.Items[2].Enabled;
                Console.WriteLine("Controls disabled during shutdown: " + controlsDisabled);
            };
            timer.Start();
            limit.Start();
            Application.Run(context);
            Console.WriteLine("Menu invoked: {0}, service exited: {1}, timeout: {2}",invoked,service.HasExited,timedOut);
            if (!invoked || !controlsDisabled || timedOut || !service.HasExited) return 3;
        }
        using (var client = new TcpClient())
        {
            try { client.Connect(IPAddress.Loopback, port); return 4; }
            catch (SocketException e) { if (e.SocketErrorCode != SocketError.ConnectionRefused) throw; }
        }
        Console.WriteLine("Port closed: " + port);
        return 0;
    }
}
