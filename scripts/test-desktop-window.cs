// NearDrop desktop window integration test for .NET Framework 4.5+ and C# 5.
//
// Build from the project root with the Windows .NET Framework compiler.
//   & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" `
//     /nologo /target:exe /platform:x64 /langversion:5 /warnaserror+ `
//     /reference:System.Windows.Forms.dll /reference:System.Drawing.dll `
//     /out:"$env:TEMP\test-desktop-window.exe" .\scripts\test-desktop-window.cs
//
// Run against an already available local service.
//   & "$env:TEMP\test-desktop-window.exe" <NearDrop.exe> <runtime> <serviceURL> `
//     [--timeout-seconds 60] [--screenshot <explicit-new-file.png>]
//
// Test plan
//   1. Validate the reflected interface and the same-origin navigation predicate.
//      Exercise IPv4, localhost, IPv6, default ports, paths and query/fragment
//      changes. Reject external hosts, lookalikes, changed ports/schemes, file,
//      javascript, data, malformed and relative URLs without navigating to them.
//   2. Construct one test-owned form and call ShowWindow on the STA UI thread.
//      Wait for its WebView2.CoreWebView2 and the service's #connection.online.
//   3. Execute JavaScript to check the service origin, NearDrop title/body and
//      a read/write round trip using a unique localStorage key.
//   4. Close the form and assert that it hides without FormClosed or disposal.
//      Call ShowWindow twice and verify the same form and WebView2 remain alive,
//      the page returns online and the localStorage value survives reopening.
//   5. Save a desktop capture of the test form's bounds only when --screenshot
//      supplies a new PNG path. Other windows overlapping it can appear there.
//   6. Remove only the test's storage key and dispose only the test-owned form.
//      A shared deadline bounds asynchronous waits. A watchdog terminates only
//      this harness if its UI thread or cleanup stalls. Every failure is nonzero.
//   Additional integration runs should cover an unavailable service, missing or
//   wrong-bitness WebView2 dependencies and a deliberately short deadline. Each
//   must fail or time out. Run once without --screenshot and once with a fresh
//   explicit PNG path. Only the latter may capture or create an image.
//
// Integration assumptions
//   The supplied EXE contains a global internal NearDropDesktopWindow deriving
//   from Form, a (string serviceUrl) constructor, a public instance void
//   ShowWindow(), an internal/private instance WebView2 field named web and an
//   internal/public static bool IsServiceUri(string candidate, string serviceUrl).
//   Closing hides the form. Dispose releases its controls without stopping the
//   service or another desktop instance. ShowWindow also restores a minimized form.
//   <runtime> is the directory passed to SetDllDirectory for the native loader.
//   <runtime>\webview contains Microsoft.Web.WebView2.Core.dll and
//   Microsoft.Web.WebView2.WinForms.dll and any other private managed dependencies.
//   The harness bitness must match the EXE and native WebView2Loader.dll.
//   A compatible installed/fixed-version WebView2 runtime is supplied by the app.
//   serviceURL is an absolute HTTP(S) loopback URL for a ready test service.
//   Its page has NearDrop in document.title and visible body text.
//   The current app uses DATA_DIR\DesktopProfile, falling back to its usual
//   LocalApplicationData directory when DATA_DIR is unset. An isolated DATA_DIR
//   can avoid sharing the profile with a real desktop. This harness does not
//   change that environment variable, the app's profile path or other storage.
//
// Scope
//   Loading the EXE never calls its entry point. No service/tray commands, process
//   enumeration, global Application.Exit or other-window automation are used.
//   Navigation event wiring and the launcher's real exit/tray path are outside
//   this test. localStorage persistence across a new process is also outside it.
//   A hard watchdog exit can skip managed cleanup. Windows closes this process's
//   windows, and no service or unrelated process is killed.
//
// API references
//   https://learn.microsoft.com/microsoft-edge/webview2/concepts/threading-model
//   https://learn.microsoft.com/dotnet/api/microsoft.web.webview2.core.corewebview2.executescriptasync

using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class DesktopWindowTest
{
    private const int FailureExitCode = 1;
    private const int UsageExitCode = 2;
    private const int TimeoutExitCode = 124;
    private const string WindowTypeName = "NearDropDesktopWindow";
    private const string WebViewTypeName = "Microsoft.Web.WebView2.WinForms.WebView2";

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetDllDirectory(string path);

    [STAThread]
    private static int Main(string[] args)
    {
        Options options;
        try
        {
            if (args.Length == 1 && (args[0] == "--help" || args[0] == "/?"))
            {
                PrintUsage();
                return 0;
            }
            options = Options.Parse(args);
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("FAIL argument validation - " + error.Message);
            PrintUsage();
            return UsageExitCode;
        }

        using (ManualResetEvent completed = new ManualResetEvent(false))
        {
            Harness test = new Harness(options);
            Thread watchdog = new Thread(delegate()
            {
                if (!completed.WaitOne(options.TimeoutMilliseconds + 10000))
                {
                    Console.Error.WriteLine("FAIL hard timeout during " + test.Phase
                        + ". Terminating only the test harness. Managed cleanup may be incomplete.");
                    Environment.Exit(TimeoutExitCode);
                }
            });
            watchdog.IsBackground = true;
            watchdog.Name = "NearDrop desktop test watchdog";
            watchdog.Start();
            try
            {
                return Run(options, test);
            }
            catch (Exception error)
            {
                error = Unwrap(error);
                Console.Error.WriteLine("FAIL during " + test.Phase + Environment.NewLine + error);
                return error is TimeoutException ? TimeoutExitCode : FailureExitCode;
            }
            finally
            {
                completed.Set();
                watchdog.Join();
            }
        }
    }

    private static int Run(Options options, Harness test)
    {
        ResolveEventHandler resolver = delegate(object sender, ResolveEventArgs args)
        {
            AssemblyName requested = new AssemblyName(args.Name);
            string name = requested.Name;
            if (String.IsNullOrEmpty(name) || name.IndexOfAny(new char[] { '/', '\\', ':' }) >= 0)
                return null;
            // Resource probes may be absent. Never search unrelated working directories.
            string candidate = Path.Combine(options.ManagedDirectory, name + ".dll");
            if (!File.Exists(candidate)) return null;
            AssemblyName available = AssemblyName.GetAssemblyName(candidate);
            if (!AssemblyName.ReferenceMatchesDefinition(requested, available)) return null;
            return Assembly.LoadFrom(candidate);
        };
        AppDomain.CurrentDomain.AssemblyResolve += resolver;
        bool nativePathSet = false;
        try
        {
            if (!SetDllDirectory(options.RuntimeDirectory))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetDllDirectory failed.");
            nativePathSet = true;
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            int result = FailureExitCode;
            Exception failure = null;
            ThreadExceptionEventHandler uiError = delegate(object sender, ThreadExceptionEventArgs args)
            {
                test.UiFailure = args.Exception;
            };
            Application.ThreadException += uiError;
            using (ApplicationContext context = new ApplicationContext())
            {
                EventHandler start = null;
                start = async delegate
                {
                    Application.Idle -= start;
                    try { await test.RunAsync(); }
                    catch (Exception error) { failure = Unwrap(error); }

                    // C# 5 does not allow await inside catch or finally.
                    try { await test.CleanupAsync(); }
                    catch (Exception error)
                    {
                        if (failure == null)
                        {
                            failure = Unwrap(error);
                            test.FailurePhase = test.Phase;
                        }
                        else Console.Error.WriteLine("FAIL cleanup - " + Unwrap(error));
                    }
                    if (failure == null && test.UiFailure != null)
                    {
                        failure = test.UiFailure;
                        test.FailurePhase = test.Phase;
                    }
                    if (failure == null)
                    {
                        Console.WriteLine("PASS NearDrop desktop window checks and owned-form cleanup.");
                        result = 0;
                    }
                    else
                    {
                        Console.Error.WriteLine("FAIL during " + test.FailurePhase
                            + Environment.NewLine + failure);
                        result = failure is TimeoutException ? TimeoutExitCode : FailureExitCode;
                    }
                    context.ExitThread();
                };
                Application.Idle += start;
                try { Application.Run(context); }
                finally
                {
                    Application.Idle -= start;
                    Application.ThreadException -= uiError;
                    // Also cover an unexpectedly terminated message loop.
                    test.DisposeOwnedForm();
                }
            }
            return result;
        }
        finally
        {
            AppDomain.CurrentDomain.AssemblyResolve -= resolver;
            // This dedicated harness made the only SetDllDirectory call in its process.
            if (nativePathSet && !SetDllDirectory(null))
                Console.Error.WriteLine("WARN unable to reset the harness DLL search directory.");
        }
    }

    private static Exception Unwrap(Exception error)
    {
        while (error is TargetInvocationException && error.InnerException != null)
            error = error.InnerException;
        return error;
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void PrintUsage()
    {
        Console.WriteLine("Usage");
        Console.WriteLine("  test-desktop-window.exe <NearDrop.exe> <runtime> <serviceURL>");
        Console.WriteLine("    [--timeout-seconds 60] [--screenshot <explicit-new-file.png>]");
        Console.WriteLine("Runtime managed assemblies must be in <runtime>\\webview.");
        Console.WriteLine("The test service must already be running on an HTTP(S) loopback origin.");
        Console.WriteLine("No screenshot is captured or saved unless --screenshot is supplied.");
        Console.WriteLine("Exit codes are 0 for success, 1 for failure, 2 for arguments, 124 for timeout.");
    }

    private sealed class Options
    {
        internal string Executable;
        internal string RuntimeDirectory;
        internal string ManagedDirectory;
        internal string ServiceUrl;
        internal Uri ServiceUri;
        internal string Screenshot;
        internal int TimeoutMilliseconds = 60000;

        internal static Options Parse(string[] args)
        {
            if (args.Length < 3) throw new ArgumentException("Expected EXE, runtime directory and serviceURL.");
            Options result = new Options();
            result.Executable = Path.GetFullPath(args[0]);
            result.RuntimeDirectory = Path.GetFullPath(args[1]);
            result.ManagedDirectory = Path.Combine(result.RuntimeDirectory, "webview");
            result.ServiceUrl = args[2];
            if (!File.Exists(result.Executable)) throw new FileNotFoundException("The target EXE does not exist.", result.Executable);
            if (!String.Equals(Path.GetExtension(result.Executable), ".exe", StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("The target must be an EXE assembly.");
            if (!Directory.Exists(result.RuntimeDirectory)) throw new DirectoryNotFoundException("The native runtime directory does not exist.");
            if (!Directory.Exists(result.ManagedDirectory)) throw new DirectoryNotFoundException("The runtime/webview managed directory does not exist.");
            if (!Uri.TryCreate(result.ServiceUrl, UriKind.Absolute, out result.ServiceUri)
                || (result.ServiceUri.Scheme != Uri.UriSchemeHttp && result.ServiceUri.Scheme != Uri.UriSchemeHttps)
                || !result.ServiceUri.IsLoopback || !String.IsNullOrEmpty(result.ServiceUri.UserInfo))
                throw new ArgumentException("serviceURL must be an absolute HTTP(S) loopback URL without credentials.");
            bool timeoutSet = false;
            for (int index = 3; index < args.Length; index++)
            {
                string option = args[index];
                if (index + 1 >= args.Length) throw new ArgumentException("Missing value for " + option + ".");
                string value = args[++index];
                if (option == "--timeout-seconds" && !timeoutSet)
                {
                    int seconds;
                    if (!Int32.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out seconds)
                        || seconds < 1 || seconds > 600)
                        throw new ArgumentException("The timeout must be an integer from 1 to 600 seconds.");
                    result.TimeoutMilliseconds = seconds * 1000;
                    timeoutSet = true;
                }
                else if (option == "--screenshot" && result.Screenshot == null)
                {
                    if (String.IsNullOrWhiteSpace(value)) throw new ArgumentException("The screenshot path is empty.");
                    result.Screenshot = Path.GetFullPath(value);
                    if (!String.Equals(Path.GetExtension(result.Screenshot), ".png", StringComparison.OrdinalIgnoreCase))
                        throw new ArgumentException("The screenshot path must have a .png extension.");
                    if (!Directory.Exists(Path.GetDirectoryName(result.Screenshot)))
                        throw new DirectoryNotFoundException("The explicit screenshot parent directory must already exist.");
                    if (File.Exists(result.Screenshot) || Directory.Exists(result.Screenshot))
                        throw new ArgumentException("The explicit screenshot path must not already exist.");
                }
                else throw new ArgumentException("Unknown or duplicate option " + option + ".");
            }
            return result;
        }
    }

    private sealed class Harness
    {
        private readonly Options options;
        private readonly Stopwatch elapsed = Stopwatch.StartNew();
        private readonly string storageKey = "__neardrop_desktop_window_test_" + Guid.NewGuid().ToString("N");
        private readonly string storageValue = Guid.NewGuid().ToString("N");
        private Form form;
        private FieldInfo webField;
        private Control web;
        private object core;
        private MethodInfo showWindow;
        private MethodInfo executeScript;
        private int closedCount;
        private int disposedCount;
        private bool storageAttempted;
        private string lastProbe = "No document probe completed.";
        private volatile string phase = "setup";
        internal Exception UiFailure;
        internal string FailurePhase = "setup";

        internal Harness(Options options) { this.options = options; }
        internal string Phase { get { return phase; } }

        internal async Task RunAsync()
        {
            SetPhase("reflected interface");
            Assembly assembly = Assembly.LoadFrom(options.Executable);
            Type windowType = assembly.GetType(WindowTypeName, true, false);
            Require(windowType.IsClass && windowType.IsNotPublic && !windowType.IsAbstract
                && typeof(Form).IsAssignableFrom(windowType),
                WindowTypeName + " must be an internal, concrete Form.");
            ConstructorInfo constructor = windowType.GetConstructor(BindingFlags.Instance | BindingFlags.Public
                | BindingFlags.NonPublic, null, new Type[] { typeof(string) }, null);
            Require(constructor != null, "Missing constructor (string serviceUrl).");
            webField = windowType.GetField("web", BindingFlags.Instance | BindingFlags.NonPublic);
            Require(webField != null && (webField.IsPrivate || webField.IsAssembly)
                && webField.FieldType.FullName == WebViewTypeName,
                "Expected an internal/private WebView2 instance field named web.");
            showWindow = windowType.GetMethod("ShowWindow", BindingFlags.Instance | BindingFlags.Public,
                null, Type.EmptyTypes, null);
            Require(showWindow != null && showWindow.ReturnType == typeof(void),
                "Expected public instance void ShowWindow().");
            MethodInfo guard = windowType.GetMethod("IsServiceUri", BindingFlags.Static | BindingFlags.Public
                | BindingFlags.NonPublic, null, new Type[] { typeof(string), typeof(string) }, null);
            Require(guard != null && (guard.IsPublic || guard.IsAssembly) && guard.ReturnType == typeof(bool),
                "Expected internal/public static bool IsServiceUri(string candidate, string serviceUrl).");
            TestOrigins(guard);
            Console.WriteLine("PASS reflected interface and same-origin navigation cases.");

            SetPhase("construct and show owned form");
            form = (Form)constructor.Invoke(new object[] { options.ServiceUrl });
            form.FormClosed += delegate { closedCount++; };
            form.Disposed += delegate { disposedCount++; };
            showWindow.Invoke(form, null);
            await WaitUntilAsync(delegate { return form.Visible && form.WindowState != FormWindowState.Minimized; });

            SetPhase("WebView2 initialization");
            PropertyInfo coreProperty = webField.FieldType.GetProperty("CoreWebView2", BindingFlags.Instance | BindingFlags.Public);
            Require(coreProperty != null, "WebView2.CoreWebView2 is missing.");
            await WaitUntilAsync(delegate
            {
                web = webField.GetValue(form) as Control;
                Require(!form.IsDisposed, "The test form was disposed during initialization.");
                if (web == null) return false;
                Require(!web.IsDisposed, "The test WebView2 was disposed during initialization.");
                core = coreProperty.GetValue(web, null);
                return core != null;
            });
            executeScript = core.GetType().GetMethod("ExecuteScriptAsync", new Type[] { typeof(string) });
            Require(executeScript != null, "CoreWebView2.ExecuteScriptAsync(string) is missing.");
            Console.WriteLine("PASS WebView2 initialized.");

            SetPhase("initial online document");
            await WaitForDocumentAsync();
            await AssertPageAsync();
            SetPhase("localStorage round trip");
            storageAttempted = true;
            await AssertScriptAsync("(function(){var k=" + JsString(storageKey)
                + ",v=" + JsString(storageValue)
                + ";if(localStorage.getItem(k)!==null)return false;localStorage.setItem(k,v);"
                + "return localStorage.getItem(k)===v;})()", "localStorage write/read failed.");
            await AssertStorageAsync();
            Console.WriteLine("PASS online document, NearDrop title/body and localStorage.");

            SetPhase("close hides the owned form");
            Form originalForm = form;
            Control originalWeb = web;
            object originalCore = core;
            form.Close();
            await WaitUntilAsync(delegate { return !form.Visible; });
            await Task.Delay(150);
            CheckHealth();
            Require(!form.IsDisposed && !form.Disposing && closedCount == 0 && disposedCount == 0,
                "Close must hide the same form without FormClosed or disposal.");
            Require(!originalWeb.IsDisposed, "Closing disposed the existing WebView2.");
            Console.WriteLine("PASS Close hid the form without disposing it.");

            SetPhase("reopen the same owned form");
            showWindow.Invoke(form, null);
            await WaitUntilAsync(delegate { return form.Visible && form.WindowState != FormWindowState.Minimized; });
            AssertSameWindow(originalForm, originalWeb, originalCore, coreProperty);
            await WaitForDocumentAsync();
            await AssertPageAsync();
            await AssertStorageAsync();

            SetPhase("ShowWindow restores the minimized form");
            form.WindowState = FormWindowState.Minimized;
            await Task.Delay(100);
            showWindow.Invoke(form, null);
            await WaitUntilAsync(delegate { return form.Visible && form.WindowState != FormWindowState.Minimized; });
            AssertSameWindow(originalForm, originalWeb, originalCore, coreProperty);
            await AssertStorageAsync();
            Console.WriteLine("PASS reopened and restored the same live form and WebView2.");

            if (options.Screenshot != null)
            {
                SetPhase("explicit screenshot");
                await Task.Delay(200);
                CheckHealth();
                SaveScreenshot();
                Console.WriteLine("PASS saved requested screenshot to " + options.Screenshot);
            }
            CheckHealth();
        }

        private void TestOrigins(MethodInfo guard)
        {
            SetPhase("same-origin predicate");
            Uri service = options.ServiceUri;
            string origin = service.GetLeftPart(UriPartial.Authority);
            CheckOrigin(guard, options.ServiceUrl, options.ServiceUrl, true, "supplied service URL");
            CheckOrigin(guard, origin, options.ServiceUrl, true, "origin without path");
            CheckOrigin(guard, origin + "/", options.ServiceUrl, true, "origin root");
            CheckOrigin(guard, origin + "/app.js?test=1#fragment", options.ServiceUrl, true, "same-origin path/query/fragment");
            CheckOrigin(guard, origin.ToUpperInvariant() + "/", options.ServiceUrl, true, "case-insensitive scheme/host");
            UriBuilder changed = new UriBuilder(service);
            changed.Port = service.Port == 65535 ? 65534 : service.Port + 1;
            CheckOrigin(guard, changed.Uri.AbsoluteUri, options.ServiceUrl, false, "changed port");
            changed = new UriBuilder(service);
            changed.Scheme = service.Scheme == Uri.UriSchemeHttp ? Uri.UriSchemeHttps : Uri.UriSchemeHttp;
            CheckOrigin(guard, changed.Uri.AbsoluteUri, options.ServiceUrl, false, "changed scheme");
            changed = new UriBuilder(service);
            changed.Host = service.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) ? "127.0.0.1" : "localhost";
            CheckOrigin(guard, changed.Uri.AbsoluteUri, options.ServiceUrl, false, "different loopback host");
            changed.Host = "example.invalid";
            CheckOrigin(guard, changed.Uri.AbsoluteUri, options.ServiceUrl, false, "external host");
            changed.UserName = "127.0.0.1";
            CheckOrigin(guard, changed.Uri.AbsoluteUri, options.ServiceUrl, false, "userinfo lookalike");
            changed = new UriBuilder(service);
            changed.Host = service.HostNameType == UriHostNameType.IPv6
                ? "localhost.example.invalid" : service.DnsSafeHost + ".example.invalid";
            CheckOrigin(guard, changed.Uri.AbsoluteUri, options.ServiceUrl, false, "host-suffix lookalike");
            CheckOrigin(guard, "http://localhost.example.invalid/", options.ServiceUrl, false, "localhost lookalike");
            CheckOrigin(guard, "file:///C:/Windows/win.ini", options.ServiceUrl, false, "file URL");
            CheckOrigin(guard, "javascript:alert(1)", options.ServiceUrl, false, "javascript URL");
            CheckOrigin(guard, "data:text/html,<h1>NearDrop</h1>", options.ServiceUrl, false, "data URL");
            CheckOrigin(guard, "about:blank", options.ServiceUrl, false, "about URL");
            CheckOrigin(guard, "ftp://127.0.0.1/", options.ServiceUrl, false, "unsupported scheme");
            CheckOrigin(guard, "//example.invalid/", options.ServiceUrl, false, "scheme-relative URL");
            CheckOrigin(guard, "/app.js", options.ServiceUrl, false, "relative URL");
            CheckOrigin(guard, "not a URL", options.ServiceUrl, false, "malformed URL");
            CheckOrigin(guard, String.Empty, options.ServiceUrl, false, "empty candidate");
            CheckOrigin(guard, null, options.ServiceUrl, false, "null candidate");
            // Use the supplied service scheme so an HTTP-only app need not support HTTPS.
            string scheme = service.Scheme + "://";
            string defaultPort = service.Scheme == Uri.UriSchemeHttp ? "80" : "443";
            CheckOrigin(guard, scheme + "127.0.0.1/path", scheme + "127.0.0.1:" + defaultPort + "/",
                true, "implicit default port");
            CheckOrigin(guard, scheme + "127.0.0.1:" + defaultPort + "/path", scheme + "127.0.0.1/",
                true, "explicit default port");
            CheckOrigin(guard, scheme + "localhost:32123/path", scheme + "localhost:32123/", true, "localhost origin");
            CheckOrigin(guard, scheme + "[::1]:32123/path", scheme + "[::1]:32123/", true, "IPv6 loopback origin");
            CheckOrigin(guard, scheme + "[::1]:32124/", scheme + "[::1]:32123/", false, "IPv6 changed port");
        }

        private void CheckOrigin(MethodInfo guard, string candidate, string serviceUrl, bool expected, string label)
        {
            CheckHealth();
            bool actual = (bool)guard.Invoke(null, new object[] { candidate, serviceUrl });
            Require(actual == expected, "IsServiceUri failed for " + label + ". Expected " + expected
                + ", got " + actual + " for " + (candidate ?? "<null>") + " against " + serviceUrl + ".");
        }

        private async Task WaitUntilAsync(Func<bool> condition)
        {
            while (true)
            {
                CheckHealth();
                if (condition()) return;
                await Task.Delay(Math.Min(50, RemainingMilliseconds()));
            }
        }

        private async Task WaitForDocumentAsync()
        {
            string script = "(function(){var c=document.querySelector('#connection');"
                + "var ready=location.origin===new URL(" + JsString(options.ServiceUrl) + " ).origin"
                + "&&(document.readyState==='interactive'||document.readyState==='complete')"
                + "&&!!document.body&&!!document.querySelector('#connection.online');"
                + "return ready?true:{href:location.href,title:document.title,readyState:document.readyState,"
                + "connectionClass:c?c.className:null};})()";
            while (true)
            {
                CheckHealth();
                lastProbe = await EvaluateAsync(script, RemainingMilliseconds());
                if (lastProbe == "true") return;
                await Task.Delay(Math.Min(100, RemainingMilliseconds()));
            }
        }

        private async Task AssertPageAsync()
        {
            await AssertScriptAsync("location.origin===new URL(" + JsString(options.ServiceUrl)
                + " ).origin&&document.title.indexOf('NearDrop')>=0"
                + "&&!!document.body&&document.body.innerText.indexOf('NearDrop')>=0"
                + "&&!!document.querySelector('#connection.online')",
                "The expected online NearDrop title/body and service origin were not present.");
        }

        private Task AssertStorageAsync()
        {
            return AssertScriptAsync("localStorage.getItem(" + JsString(storageKey) + ")===" + JsString(storageValue),
                "The test localStorage value was missing or changed.");
        }

        private async Task AssertScriptAsync(string script, string message)
        {
            string result = await EvaluateAsync(script, RemainingMilliseconds());
            CheckHealth();
            Require(result == "true", message + " JavaScript returned " + result + ".");
        }

        private async Task<string> EvaluateAsync(string script, int timeoutMilliseconds)
        {
            Task<string> operation = executeScript.Invoke(core, new object[] { script }) as Task<string>;
            Require(operation != null, "ExecuteScriptAsync must return Task<string>.");
            using (CancellationTokenSource delay = new CancellationTokenSource())
            {
                Task deadline = Task.Delay(timeoutMilliseconds, delay.Token);
                Task finished = await Task.WhenAny(operation, deadline);
                if (finished != operation)
                {
                    // Observe a later script failure without blocking the UI thread.
                    ObserveFailure(operation);
                    throw new TimeoutException("Timed out executing JavaScript during " + phase
                        + ". Last document probe was " + lastProbe);
                }
                delay.Cancel();
                return await operation;
            }
        }

        private static void ObserveFailure(Task operation)
        {
            operation.ContinueWith(delegate(Task failed) { GC.KeepAlive(failed.Exception); },
                CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
        }

        private void AssertSameWindow(Form originalForm, Control originalWeb, object originalCore, PropertyInfo coreProperty)
        {
            CheckHealth();
            Require(Object.ReferenceEquals(form, originalForm) && !form.IsDisposed && !form.Disposing
                && form.Visible && closedCount == 0 && disposedCount == 0,
                "Reopening must retain the same visible, undisposed form.");
            Require(Object.ReferenceEquals(webField.GetValue(form), originalWeb) && !originalWeb.IsDisposed,
                "Reopening must retain the existing live WebView2 control.");
            Require(Object.ReferenceEquals(coreProperty.GetValue(originalWeb, null), originalCore),
                "Reopening replaced the existing CoreWebView2 instance.");
        }

        private void SaveScreenshot()
        {
            Rectangle bounds = Rectangle.Intersect(form.Bounds, SystemInformation.VirtualScreen);
            Require(form.Visible && bounds.Width > 0 && bounds.Height > 0,
                "The test form has no visible desktop bounds to capture.");
            using (Bitmap bitmap = new Bitmap(bounds.Width, bounds.Height))
            using (Graphics graphics = Graphics.FromImage(bitmap))
            using (MemoryStream png = new MemoryStream())
            {
                graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
                bitmap.Save(png, ImageFormat.Png);
                // CreateNew also protects against a file appearing after argument validation.
                using (FileStream output = new FileStream(options.Screenshot, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    png.Position = 0;
                    png.CopyTo(output);
                }
            }
        }

        internal async Task CleanupAsync()
        {
            phase = "owned-form cleanup";
            Exception failure = null;
            if (storageAttempted && form != null && !form.IsDisposed && web != null && !web.IsDisposed && core != null)
            {
                try
                {
                    string result = await EvaluateAsync("(function(){if(location.origin!==new URL("
                        + JsString(options.ServiceUrl) + " ).origin)return false;var k=" + JsString(storageKey)
                        + ",v=" + JsString(storageValue)
                        + ";if(localStorage.getItem(k)===v)localStorage.removeItem(k);"
                        + "return localStorage.getItem(k)!==v;})()", 2000);
                    Require(result == "true", "Could not confirm removal of the test-owned localStorage key " + storageKey + ".");
                }
                catch (Exception error) { failure = Unwrap(error); }
            }
            else if (storageAttempted)
            {
                failure = new InvalidOperationException("The test WebView2 was unavailable for removal of storage key " + storageKey + ".");
            }
            try { DisposeOwnedForm(); }
            catch (Exception error)
            {
                if (failure == null) failure = Unwrap(error);
                else Console.Error.WriteLine("FAIL disposing the owned form - " + Unwrap(error));
            }
            if (failure != null) throw new InvalidOperationException("Owned-form cleanup failed.", failure);
            Console.WriteLine("PASS test-owned storage cleanup and form disposal.");
        }

        internal void DisposeOwnedForm()
        {
            if (form == null) return;
            if (!form.IsDisposed) form.Dispose();
            Require(form.IsDisposed, "Dispose did not dispose the test-owned form.");
        }

        private void SetPhase(string value)
        {
            phase = value;
            FailurePhase = value;
            CheckHealth();
        }

        private void CheckHealth()
        {
            if (UiFailure != null) throw new InvalidOperationException("Unhandled test UI exception.", UiFailure);
            RemainingMilliseconds();
        }

        private int RemainingMilliseconds()
        {
            long remaining = options.TimeoutMilliseconds - elapsed.ElapsedMilliseconds;
            if (remaining <= 0)
                throw new TimeoutException("The shared test deadline expired during " + phase
                    + ". Last document probe was " + lastProbe);
            return (int)remaining;
        }

        private static string JsString(string value)
        {
            // Emit ASCII-only JSON string literals for both JavaScript and URL inputs.
            StringBuilder result = new StringBuilder("\"");
            foreach (char character in value)
            {
                if (character >= ' ' && character <= '~' && character != '\"' && character != '\\')
                    result.Append(character);
                else result.Append("\\u").Append(((int)character).ToString("x4", CultureInfo.InvariantCulture));
            }
            return result.Append('\"').ToString();
        }
    }
}
