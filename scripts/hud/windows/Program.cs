using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace JarvisHUD
{
    internal static class NativeMethods
    {
        public const int GWL_EXSTYLE = -20;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const uint WM_NCLBUTTONDOWN = 0x00A1;
        public static readonly IntPtr HTCAPTION = new IntPtr(2);

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    }

    internal sealed class HudWindow : Window
    {
        private readonly string _apiBase;
        private readonly string _apiKey;
        private readonly string _settingsJson;
        private readonly string _sessionToken;
        private readonly string _url;
        private readonly string _stateDir;
        private readonly string _windowStatePath;
        private readonly WebView2 _webView;
        private readonly DispatcherTimer _saveTimer;
        private bool _suppressCloseNotify;
        private bool _closed;
        private bool _webViewReady;
        private bool _loginExpanded;
        private Rect _orbRect;

        private static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };

        public HudWindow(string url, string apiBase, string apiKey, string settingsJson,
            string sessionToken, double? x, double? y, double? width, double? height)
        {
            _url = url;
            _apiBase = (apiBase ?? "").TrimEnd('/');
            _apiKey = apiKey ?? "";
            _settingsJson = settingsJson;
            _sessionToken = sessionToken ?? "";
            _stateDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "JarvisHUD");
            Directory.CreateDirectory(_stateDir);
            _windowStatePath = Path.Combine(_stateDir, "window.json");

            Title = "Jarvis HUD";
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            // A near-transparent background keeps WPF hit testing active for the
            // hosted WebView2 window; fully transparent layered windows let
            // clicks fall through to the desktop.
            Background = new SolidColorBrush(System.Windows.Media.Color.FromArgb(1, 0, 0, 0));
            Topmost = true;
            ShowInTaskbar = false;
            ShowActivated = false;
            ResizeMode = ResizeMode.CanResize;
            MinWidth = 80;
            MinHeight = 80;
            WindowStartupLocation = WindowStartupLocation.Manual;

            var rect = ReadInitialRect(width, height, x, y);
            Left = rect.Left;
            Top = rect.Top;
            Width = rect.Width;
            Height = rect.Height;

            _webView = new WebView2
            {
                HorizontalAlignment = HorizontalAlignment.Stretch,
                VerticalAlignment = VerticalAlignment.Stretch,
                DefaultBackgroundColor = System.Drawing.Color.Transparent,
            };
            Content = _webView;

            SourceInitialized += OnSourceInitialized;
            Loaded += OnLoaded;
            Closed += OnClosed;

            _saveTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(400) };
            _saveTimer.Tick += (s, e) =>
            {
                _saveTimer.Stop();
                SaveGeometry();
            };
            LocationChanged += (s, e) => ScheduleSave();
            SizeChanged += (s, e) => ScheduleSave();
        }

        private Rect ReadInitialRect(double? width, double? height, double? x, double? y)
        {
            double w = Clamp(width ?? 140, 80, 1600);
            double h = Clamp(height ?? 140, 80, 1600);
            try
            {
                if (File.Exists(_windowStatePath))
                {
                    var data = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                        File.ReadAllText(_windowStatePath));
                    double sx = ToDouble(data, "x", 0);
                    double sy = ToDouble(data, "y", 0);
                    double sw = Clamp(ToDouble(data, "width", w), 80, 1600);
                    double sh = Clamp(ToDouble(data, "height", h), 80, 1600);
                    var saved = new Rect(sx, sy, sw, sh);
                    if (IsOnScreen(saved))
                    {
                        return saved;
                    }
                }
            }
            catch
            {
                // Ignore a damaged state file.
            }

            var area = SystemParameters.WorkArea;
            double left = x.HasValue ? x.Value : area.Right - w - 16;
            double top = y.HasValue ? y.Value : area.Top + 16;
            var candidate = new Rect(left, top, w, h);
            if (IsOnScreen(candidate))
            {
                return candidate;
            }
            return new Rect(area.Right - w - 16, area.Top + 16, w, h);
        }

        private static double ToDouble(Dictionary<string, object> data, string key, double fallback)
        {
            object value;
            if (data == null || !data.TryGetValue(key, out value) || value == null)
            {
                return fallback;
            }
            try
            {
                return Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture);
            }
            catch
            {
                return fallback;
            }
        }

        private static double Clamp(double value, double min, double max)
        {
            if (double.IsNaN(value) || double.IsInfinity(value))
            {
                return min;
            }
            return Math.Max(min, Math.Min(max, value));
        }

        private bool IsOnScreen(Rect rect)
        {
            double left = SystemParameters.VirtualScreenLeft;
            double top = SystemParameters.VirtualScreenTop;
            double right = left + SystemParameters.VirtualScreenWidth;
            double bottom = top + SystemParameters.VirtualScreenHeight;
            return rect.Right > left + 10 && rect.Bottom > top + 10 &&
                   rect.Left < right - 10 && rect.Top < bottom - 10;
        }

        private void OnSourceInitialized(object sender, EventArgs e)
        {
            var handle = new WindowInteropHelper(this).Handle;
            int exStyle = NativeMethods.GetWindowLong(handle, NativeMethods.GWL_EXSTYLE);
            NativeMethods.SetWindowLong(handle, NativeMethods.GWL_EXSTYLE,
                exStyle | NativeMethods.WS_EX_TOOLWINDOW);
        }

        private async void OnLoaded(object sender, RoutedEventArgs e)
        {
            try
            {
                var userData = Path.Combine(_stateDir, "WebView2");
                Directory.CreateDirectory(userData);
                var environment = await CoreWebView2Environment.CreateAsync(null, userData, null);
                await _webView.EnsureCoreWebView2Async(environment);
                _webViewReady = true;
                var core = _webView.CoreWebView2;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.IsZoomControlEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = false;
                core.WebMessageReceived += OnWebMessageReceived;

                const string bootstrap =
                    "(function(){" +
                    "if (window.top !== window) return;" +
                    "window.__JARVIS_HUD_NATIVE__ = true;" +
                    "window.__jarvisHudNativePost = function(message){" +
                    "  try { window.chrome.webview.postMessage(String(message)); } catch (e) {}" +
                    "};" +
                    "})();";
                await core.AddScriptToExecuteOnDocumentCreatedAsync(bootstrap);
                if (!string.IsNullOrEmpty(_sessionToken))
                {
                    var tokenLiteral = new JavaScriptSerializer().Serialize(_sessionToken);
                    var tokenSeed =
                        "try { localStorage.setItem('myjarvis-session', " + tokenLiteral + "); } catch (e) {}";
                    await core.AddScriptToExecuteOnDocumentCreatedAsync(tokenSeed);
                }
                if (!string.IsNullOrEmpty(_settingsJson))
                {
                    var literal = new JavaScriptSerializer().Serialize(_settingsJson);
                    var seed =
                        "try { localStorage.setItem('myjarvis-settings', " + literal + "); } catch (e) {}";
                    await core.AddScriptToExecuteOnDocumentCreatedAsync(seed);
                }
                _webView.DefaultBackgroundColor = System.Drawing.Color.Transparent;
                _webView.Source = new Uri(_url);
                PostStateAsync(true);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Jarvis HUD could not start WebView2.\n\n" + ex.Message +
                    "\n\nMake sure Microsoft Edge WebView2 Runtime is installed.",
                    "Jarvis HUD", MessageBoxButton.OK, MessageBoxImage.Error);
                Close();
            }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string command;
            try
            {
                command = e.TryGetWebMessageAsString();
            }
            catch
            {
                return;
            }
            if (command == "activate")
            {
                _ = PostEventAsync("activate");
            }
            else if (command == "close")
            {
                Close();
            }
            else if (command == "login")
            {
                EnterLoginMode();
            }
            else if (command == "hud")
            {
                ExitLoginMode();
            }
            else if (command == "drag")
            {
                var handle = new WindowInteropHelper(this).Handle;
                NativeMethods.ReleaseCapture();
                NativeMethods.SendMessage(handle, NativeMethods.WM_NCLBUTTONDOWN,
                    NativeMethods.HTCAPTION, IntPtr.Zero);
            }
            else if (command.StartsWith("resize:", StringComparison.Ordinal))
            {
                ResizeOrb(command.Substring("resize:".Length));
            }
        }

        private void ResizeOrb(string spec)
        {
            if (_closed)
            {
                return;
            }
            var parts = spec.Split('x');
            if (parts.Length != 2)
            {
                return;
            }
            double parsedW;
            double parsedH;
            var culture = System.Globalization.CultureInfo.InvariantCulture;
            if (!double.TryParse(parts[0], System.Globalization.NumberStyles.Float, culture, out parsedW) ||
                !double.TryParse(parts[1], System.Globalization.NumberStyles.Float, culture, out parsedH))
            {
                return;
            }
            double w = Clamp(parsedW, 80, 1600);
            double h = Clamp(parsedH, 80, 1600);
            if (_loginExpanded)
            {
                double orbCx = _orbRect.Left + _orbRect.Width / 2;
                double orbCy = _orbRect.Top + _orbRect.Height / 2;
                _orbRect = new Rect(orbCx - w / 2, orbCy - h / 2, w, h);
                return;
            }
            double centerX = Left + Width / 2;
            double centerY = Top + Height / 2;
            Left = centerX - w / 2;
            Top = centerY - h / 2;
            Width = w;
            Height = h;
        }

        private async Task PostEventAsync(string type)
        {
            var payload = new Dictionary<string, object> { { "type", type } };
            await SendJsonAsync("/v1/hud/native/events", payload);
        }

        private void PostStateAsync(bool running)
        {
            if (string.IsNullOrEmpty(_apiBase))
            {
                return;
            }
            var payload = new Dictionary<string, object>
            {
                { "running", running },
                { "remote", true },
                { "confirmed", true },
                { "pid", Process.GetCurrentProcess().Id },
            };
            _ = SendJsonAsync("/v1/hud/native/state", payload);
        }

        private void PostStateSync(bool running)
        {
            if (string.IsNullOrEmpty(_apiBase))
            {
                return;
            }
            var payload = new Dictionary<string, object>
            {
                { "running", running },
                { "remote", true },
                { "confirmed", true },
                { "pid", Process.GetCurrentProcess().Id },
            };
            try
            {
                Task.Run(() => SendJsonAsync("/v1/hud/native/state", payload)).Wait(1200);
            }
            catch
            {
                // The HUD can close even when the backend is unreachable.
            }
        }

        private async Task SendJsonAsync(string path, Dictionary<string, object> payload)
        {
            if (string.IsNullOrEmpty(_apiBase))
            {
                return;
            }
            try
            {
                using (var request = new HttpRequestMessage(HttpMethod.Post, _apiBase + path))
                {
                    if (!string.IsNullOrEmpty(_apiKey))
                    {
                        request.Headers.Authorization =
                            new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", _apiKey);
                    }
                    var json = new JavaScriptSerializer().Serialize(payload);
                    request.Content = new StringContent(json, Encoding.UTF8, "application/json");
                    using (var response = await Http.SendAsync(request).ConfigureAwait(false))
                    {
                    }
                }
            }
            catch
            {
                // Best effort; the main window notices a missing heartbeat.
            }
        }

        private void EnterLoginMode()
        {
            if (_loginExpanded || _closed)
            {
                return;
            }
            _saveTimer.Stop();
            _orbRect = new Rect(Left, Top, Width, Height);
            _loginExpanded = true;
            var area = SystemParameters.WorkArea;
            double w = Math.Min(440, Math.Max(80, area.Width - 32));
            double h = Math.Min(640, Math.Max(80, area.Height - 32));
            double left = Math.Max(area.Left + 16, Math.Min(Left, area.Right - w - 16));
            double top = Math.Max(area.Top + 16, Math.Min(Top, area.Bottom - h - 16));
            Left = left;
            Top = top;
            Width = w;
            Height = h;
        }

        private void ExitLoginMode()
        {
            if (!_loginExpanded || _closed)
            {
                return;
            }
            _loginExpanded = false;
            Left = _orbRect.Left;
            Top = _orbRect.Top;
            Width = _orbRect.Width;
            Height = _orbRect.Height;
        }

        private void ScheduleSave()
        {
            if (!IsLoaded || _closed || _loginExpanded)
            {
                return;
            }
            _saveTimer.Stop();
            _saveTimer.Start();
        }

        private void SaveGeometry()
        {
            if (_loginExpanded)
            {
                return;
            }
            try
            {
                var data = new Dictionary<string, object>
                {
                    { "x", Left },
                    { "y", Top },
                    { "width", Width },
                    { "height", Height },
                };
                File.WriteAllText(_windowStatePath, new JavaScriptSerializer().Serialize(data));
            }
            catch
            {
                // Geometry persistence is optional.
            }
        }

        public void PostHeartbeat()
        {
            if (_closed || !IsLoaded)
            {
                return;
            }
            PostStateAsync(true);
        }

        public void ForceClose()
        {
            _suppressCloseNotify = true;
            try
            {
                _saveTimer.Stop();
            }
            catch
            {
            }
            try
            {
                Close();
            }
            catch
            {
            }
        }

        public void SuppressCloseNotify()
        {
            _suppressCloseNotify = true;
        }

        private void OnClosed(object sender, EventArgs e)
        {
            _closed = true;
            _saveTimer.Stop();
            SaveGeometry();
            if (!_suppressCloseNotify)
            {
                PostStateSync(false);
            }
            if (_webViewReady)
            {
                try
                {
                    _webView.Dispose();
                }
                catch
                {
                }
            }
        }
    }

    internal sealed class HudController
    {
        public const int Port = 47321;
        private readonly Application _app;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private HudWindow _window;
        private readonly List<HudWindow> _windows = new List<HudWindow>();
        private readonly DispatcherTimer _heartbeat = new DispatcherTimer { Interval = TimeSpan.FromSeconds(4) };
        private TcpListener _listener;

        public HudController(Application app)
        {
            _app = app;
            _heartbeat.Tick += (s, e) =>
            {
                foreach (var window in _windows.ToArray())
                {
                    try
                    {
                        window.PostHeartbeat();
                    }
                    catch
                    {
                    }
                }
            };
        }

        public void Start()
        {
            _heartbeat.Start();
            _listener = new TcpListener(IPAddress.Loopback, Port);
            _listener.Start(16);
            var thread = new Thread(AcceptLoop) { IsBackground = true, Name = "JarvisHudBridge" };
            thread.Start();
        }

        private void AcceptLoop()
        {
            while (true)
            {
                TcpClient client;
                try
                {
                    client = _listener.AcceptTcpClient();
                }
                catch
                {
                    return;
                }
                ThreadPool.QueueUserWorkItem(_ => HandleClient(client));
            }
        }

        private void HandleClient(TcpClient client)
        {
            try
            {
                using (client)
                {
                    client.ReceiveTimeout = 3000;
                    client.SendTimeout = 3000;
                    var stream = client.GetStream();
                    var raw = ReadRequest(stream);
                    if (raw == null)
                    {
                        return;
                    }
                    var headerEnd = raw.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                    if (headerEnd < 0)
                    {
                        Respond(stream, 400, "Bad Request", "{}", null);
                        return;
                    }
                    var headerText = raw.Substring(0, headerEnd);
                    var lines = headerText.Split(new[] { "\r\n" }, StringSplitOptions.None);
                    var requestLine = lines[0].Split(' ');
                    if (requestLine.Length < 2)
                    {
                        Respond(stream, 400, "Bad Request", "{}", null);
                        return;
                    }
                    var method = requestLine[0].ToUpperInvariant();
                    var path = requestLine[1].Split('?')[0];
                    string origin = null;
                    int contentLength = 0;
                    for (int i = 1; i < lines.Length; i++)
                    {
                        int colon = lines[i].IndexOf(':');
                        if (colon <= 0)
                        {
                            continue;
                        }
                        var name = lines[i].Substring(0, colon).Trim();
                        var value = lines[i].Substring(colon + 1).Trim();
                        if (name.Equals("Origin", StringComparison.OrdinalIgnoreCase))
                        {
                            origin = value;
                        }
                        else if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                        {
                            int.TryParse(value, out contentLength);
                        }
                    }
                    contentLength = Math.Max(0, Math.Min(contentLength, 2 * 1024 * 1024));
                    var bodyBytes = Encoding.UTF8.GetBytes(raw.Substring(headerEnd + 4));
                    string body = bodyBytes.Length > 0 && raw.Length > headerEnd + 4
                        ? raw.Substring(headerEnd + 4)
                        : "";
                    if (method == "OPTIONS")
                    {
                        Respond(stream, 204, "No Content", "", origin);
                        return;
                    }
                    if (method == "GET" && path == "/ping")
                    {
                        Respond(stream, 200, "OK", "{\"ok\":true}", origin);
                        return;
                    }
                    if (method == "POST" && path == "/open")
                    {
                        try
                        {
                            var data = _json.Deserialize<Dictionary<string, object>>(body);
                            bool created = OpenWindow(data);
                            Respond(stream, created ? 200 : 500, created ? "OK" : "Error",
                                created ? "{\"ok\":true}" : "{\"ok\":false}", origin);
                        }
                        catch (Exception ex)
                        {
                            var error = _json.Serialize(new Dictionary<string, object>
                            {
                                { "ok", false },
                                { "error", ex.Message }
                            });
                            Respond(stream, 400, "Bad Request", error, origin);
                        }
                        return;
                    }
                    if (method == "POST" && path == "/close")
                    {
                        CloseWindow();
                        Respond(stream, 200, "OK", "{\"ok\":true}", origin);
                        return;
                    }
                    Respond(stream, 404, "Not Found", "{}", origin);
                }
            }
            catch
            {
                // Drop malformed connections.
            }
        }

        private static string ReadRequest(NetworkStream stream)
        {
            var buffer = new byte[8192];
            var ms = new MemoryStream();
            int headerEnd = -1;
            int contentLength = 0;
            while (true)
            {
                int read = stream.Read(buffer, 0, buffer.Length);
                if (read <= 0)
                {
                    break;
                }
                ms.Write(buffer, 0, read);
                var text = Encoding.UTF8.GetString(ms.ToArray());
                headerEnd = text.IndexOf("\r\n\r\n", StringComparison.Ordinal);
                if (headerEnd >= 0)
                {
                    if (contentLength == 0)
                    {
                        foreach (var line in text.Substring(0, headerEnd).Split(new[] { "\r\n" }, StringSplitOptions.None))
                        {
                            if (line.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase))
                            {
                                int.TryParse(line.Substring("Content-Length:".Length).Trim(), out contentLength);
                            }
                        }
                    }
                    var headerBytes = Encoding.UTF8.GetByteCount(text.Substring(0, headerEnd + 4));
                    if (ms.Length >= headerBytes + contentLength)
                    {
                        break;
                    }
                }
                if (ms.Length > 3 * 1024 * 1024)
                {
                    break;
                }
            }
            return ms.Length == 0 ? null : Encoding.UTF8.GetString(ms.ToArray());
        }

        private static void Respond(NetworkStream stream, int status, string reason, string body, string origin)
        {
            var bodyBytes = Encoding.UTF8.GetBytes(body ?? "");
            var headers = new StringBuilder();
            headers.Append("HTTP/1.1 ").Append(status).Append(' ').Append(reason).Append("\r\n");
            headers.Append("Content-Type: application/json; charset=utf-8\r\n");
            headers.Append("Content-Length: ").Append(bodyBytes.Length).Append("\r\n");
            headers.Append("Access-Control-Allow-Origin: ").Append(string.IsNullOrEmpty(origin) ? "*" : origin).Append("\r\n");
            headers.Append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
            headers.Append("Access-Control-Allow-Headers: Content-Type\r\n");
            headers.Append("Access-Control-Allow-Private-Network: true\r\n");
            headers.Append("Connection: close\r\n\r\n");
            var headerBytes = Encoding.ASCII.GetBytes(headers.ToString());
            stream.Write(headerBytes, 0, headerBytes.Length);
            if (bodyBytes.Length > 0)
            {
                stream.Write(bodyBytes, 0, bodyBytes.Length);
            }
            stream.Flush();
        }

        private void CloseWindow()
        {
            try
            {
                _app.Dispatcher.Invoke(new Action(() =>
                {
                    foreach (var window in _windows.ToArray())
                    {
                        try
                        {
                            window.ForceClose();
                        }
                        catch
                        {
                        }
                    }
                    _windows.Clear();
                    _window = null;
                }));
            }
            catch
            {
                // Nothing to close.
            }
        }

        private bool OpenWindow(Dictionary<string, object> data)
        {
            if (data == null)
            {
                return false;
            }
            string url = Convert.ToString(data.ContainsKey("url") ? data["url"] : null);
            string apiBase = Convert.ToString(data.ContainsKey("apiBase") ? data["apiBase"] : null);
            if (string.IsNullOrEmpty(url))
            {
                return false;
            }
            Dictionary<string, object> settings = null;
            object settingsObj;
            if (data.TryGetValue("settings", out settingsObj))
            {
                settings = settingsObj as Dictionary<string, object>;
            }
            string settingsJson = settings != null ? _json.Serialize(settings) : null;
            string sessionToken = "";
            object tokenObj;
            if (data.TryGetValue("sessionToken", out tokenObj) && tokenObj != null)
            {
                sessionToken = Convert.ToString(tokenObj);
            }
            string apiKey = "";
            if (settings != null && settings.ContainsKey("apiKey") && settings["apiKey"] != null)
            {
                apiKey = Convert.ToString(settings["apiKey"]);
            }
            double? x = OptionalDouble(data, "x");
            double? y = OptionalDouble(data, "y");
            double? width = OptionalDouble(data, "width");
            double? height = OptionalDouble(data, "height");

            bool created = (bool)_app.Dispatcher.Invoke(new Func<bool>(() =>
            {
                try
                {
                    foreach (var old in _windows.ToArray())
                    {
                        try
                        {
                            old.ForceClose();
                        }
                        catch
                        {
                        }
                    }
                    _windows.Clear();
                    _window = null;
                    var window = new HudWindow(url, apiBase, apiKey, settingsJson,
                        sessionToken, x, y, width, height);
                    _window = window;
                    _windows.Add(window);
                    window.Closed += (s, e) =>
                    {
                        _windows.Remove(window);
                        if (ReferenceEquals(_window, window))
                        {
                            _window = null;
                        }
                    };
                    window.Show();
                    return true;
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        "Jarvis HUD could not open.\n\n" + ex.Message,
                        "Jarvis HUD", MessageBoxButton.OK, MessageBoxImage.Error);
                    return false;
                }
            }));
            if (created && !string.IsNullOrEmpty(apiBase))
            {
                try
                {
                    var payload = new Dictionary<string, object>
                    {
                        { "running", true },
                        { "remote", true },
                        { "confirmed", true },
                        { "pid", Process.GetCurrentProcess().Id },
                    };
                    using (var request = new HttpRequestMessage(HttpMethod.Post, apiBase.TrimEnd('/') + "/v1/hud/native/state"))
                    {
                        if (!string.IsNullOrEmpty(apiKey))
                        {
                            request.Headers.Authorization =
                                new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", apiKey);
                        }
                        request.Content = new StringContent(_json.Serialize(payload), Encoding.UTF8, "application/json");
                        using (var http = new HttpClient { Timeout = TimeSpan.FromSeconds(1.2) })
                        {
                            http.SendAsync(request).GetAwaiter().GetResult();
                        }
                    }
                }
                catch
                {
                    // The main window will notice via the status poll.
                }
            }
            return created;
        }

        private static double? OptionalDouble(Dictionary<string, object> data, string key)
        {
            object value;
            if (data == null || !data.TryGetValue(key, out value) || value == null)
            {
                return null;
            }
            try
            {
                double number = Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture);
                return double.IsNaN(number) || double.IsInfinity(number) ? (double?)null : number;
            }
            catch
            {
                return null;
            }
        }
    }

    internal static class Program
    {
        private static Mutex _mutex;

        [STAThread]
        public static void Main(string[] args)
        {
            bool createdNew;
            _mutex = new Mutex(true, "Local\\JarvisHUD", out createdNew);
            if (!createdNew)
            {
                return;
            }
            try
            {
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
                var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                var controller = new HudController(app);
                try
                {
                    controller.Start();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        "Jarvis HUD could not start its local bridge on port " +
                        HudController.Port + ".\n\n" + ex.Message,
                        "Jarvis HUD", MessageBoxButton.OK, MessageBoxImage.Error);
                    return;
                }
                app.Run();
            }
            finally
            {
                try
                {
                    _mutex.ReleaseMutex();
                }
                catch
                {
                }
            }
        }
    }
}
