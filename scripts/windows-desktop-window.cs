using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

// The existing local UI runs inside this window. It has no native script bridge.
internal sealed class NearDropDesktopWindow : Form
{
    private readonly string serviceUrl;
    private readonly WebView2 web;
    private readonly Label loading;
    private readonly ToolStripStatusLabel status;
    private bool initialized;
    private bool disposing;
    internal bool CloseToTray = true;

    public NearDropDesktopWindow(string serviceUrl)
    {
        Uri parsed;
        if (!Uri.TryCreate(serviceUrl, UriKind.Absolute, out parsed) || parsed.Scheme != "http" ||
            !String.IsNullOrEmpty(parsed.UserInfo)) throw new ArgumentException("快船服务地址无效。");
        this.serviceUrl = parsed.GetLeftPart(UriPartial.Authority) + "/";
        Text = "快船 · 局域网文件传输";
        Name = "NearDropDesktopWindow";
        ClientSize = new Size(1240, 820);
        MinimumSize = new Size(900, 650);
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        Font = new Font("Microsoft YaHei UI", 9F);
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = Color.FromArgb(246, 248, 252);
        web = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = BackColor };
        loading = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter,
            Text = "正在打开快船…", Font = new Font(Font.FontFamily, 12F), BackColor = BackColor };
        var bar = new StatusStrip { SizingGrip = true };
        status = new ToolStripStatusLabel("关闭窗口后继续在托盘运行，可双击托盘图标重新打开。") { Spring = true, TextAlign = ContentAlignment.MiddleLeft };
        bar.Items.Add(status);
        Controls.Add(web);
        Controls.Add(loading);
        Controls.Add(bar);
        Shown += async delegate { await Initialize(); };
    }

    internal static bool IsServiceUri(string candidate, string serviceUrl)
    {
        Uri uri, service;
        return Uri.TryCreate(candidate, UriKind.Absolute, out uri) &&
            Uri.TryCreate(serviceUrl, UriKind.Absolute, out service) &&
            (uri.Scheme == "http" || uri.Scheme == "https") && uri.Scheme == service.Scheme &&
            String.Equals(uri.IdnHost, service.IdnHost, StringComparison.OrdinalIgnoreCase) &&
            uri.Port == service.Port && String.IsNullOrEmpty(uri.UserInfo);
    }

    public void ShowWindow()
    {
        if (IsDisposed) return;
        if (!Visible) Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        BringToFront();
    }

    internal void DisableTrayMode()
    {
        CloseToTray = false;
        status.Text = "关闭窗口时会询问是否停止服务并退出快船。";
    }

    private async Task Initialize()
    {
        if (initialized || disposing) return;
        initialized = true;
        try
        {
            string root = Environment.GetEnvironmentVariable("DATA_DIR");
            if (String.IsNullOrWhiteSpace(root)) root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NearDrop");
            string profile = Path.Combine(Path.GetFullPath(root), "DesktopProfile");
            Directory.CreateDirectory(profile);
            var options = new CoreWebView2EnvironmentOptions();
            options.Language = "zh-CN";
            var environment = await CoreWebView2Environment.CreateAsync(null, profile, options);
            if (disposing) return;
            await web.EnsureCoreWebView2Async(environment);
            if (disposing) return;
            var core = web.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsWebMessageEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsPasswordAutosaveEnabled = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e) {
                if (!IsServiceUri(e.Uri, this.serviceUrl))
                {
                    e.Cancel = true;
                    status.Text = "已阻止离开快船。外部链接请复制后按需打开。";
                }
            };
            core.FrameNavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e) {
                if (!IsServiceUri(e.Uri, this.serviceUrl)) e.Cancel = true;
            };
            core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e) {
                e.Handled = true;
                // Untrusted shared text cannot open another application or replace this UI.
                if (e.IsUserInitiated && IsServiceUri(e.Uri, this.serviceUrl)) core.Navigate(e.Uri);
                else status.Text = "外部链接请复制后按需打开，快船窗口会保留当前页面。";
            };
            core.PermissionRequested += delegate(object sender, CoreWebView2PermissionRequestedEventArgs e) {
                e.State = CoreWebView2PermissionState.Deny;
                if (e.PermissionKind == CoreWebView2PermissionKind.ClipboardRead && e.IsUserInitiated && IsServiceUri(e.Uri, this.serviceUrl))
                    e.State = CoreWebView2PermissionState.Allow;
            };
            core.DownloadStarting += DownloadStarting;
            core.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs e) {
                if (disposing) return;
                loading.Visible = !e.IsSuccess;
                if (!e.IsSuccess) loading.Text = "暂时无法连接快船服务。请从托盘退出后重新启动。";
            };
            core.ProcessFailed += delegate { if (!disposing) {
                loading.Text = "快船界面暂时停止响应，请从托盘退出后重新启动。";
                loading.Visible = true;
            }};
            core.Navigate(this.serviceUrl);
        }
        catch (Exception error)
        {
            if (disposing) return;
            loading.Text = "独立窗口未能打开。请确认已安装 Microsoft Edge WebView2 运行时，或退出后重试。\r\n\r\n" + error.Message;
            loading.Visible = true;
            status.Text = "安装运行时的官方入口 https://developer.microsoft.com/microsoft-edge/webview2/";
        }
    }

    private void DownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs e)
    {
        e.Handled = true;
        Uri uri;
        if (!IsServiceUri(e.DownloadOperation.Uri, serviceUrl) ||
            !Uri.TryCreate(e.DownloadOperation.Uri, UriKind.Absolute, out uri) || !uri.AbsolutePath.StartsWith("/api/files/", StringComparison.Ordinal))
        {
            e.Cancel = true;
            return;
        }
        var download = e.DownloadOperation;
        var deferral = e.GetDeferral();
        BeginInvoke(new Action(delegate {
            try
            {
                if (disposing) { e.Cancel = true; return; }
                using (var dialog = new SaveFileDialog { Title = "保存收到的文件", FileName = Path.GetFileName(e.ResultFilePath),
                    Filter = "所有文件 (*.*)|*.*", OverwritePrompt = true, RestoreDirectory = true })
                {
                    if (dialog.ShowDialog(this) != DialogResult.OK) { e.Cancel = true; return; }
                    e.ResultFilePath = dialog.FileName;
                    status.Text = "正在下载 " + Path.GetFileName(dialog.FileName);
                }
                download.StateChanged += delegate {
                    if (disposing) return;
                    if (download.State == CoreWebView2DownloadState.Completed) status.Text = "文件已保存。确认内容后，可在传输记录中点击确认收到。";
                    if (download.State == CoreWebView2DownloadState.Interrupted) status.Text = "下载已中断，请重新点击下载文件。";
                };
            }
            catch (Exception) { e.Cancel = true; if (!disposing) status.Text = "无法保存文件，请选择可写入的目录后重试。"; }
            finally { deferral.Complete(); }
        }));
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (CloseToTray && !disposing && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
        }
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) this.disposing = true;
        base.Dispose(disposing);
    }
}
