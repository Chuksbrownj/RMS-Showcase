using Android.App;
using Android.OS;
using Android.Webkit;
using Android.Widget;
using Android.Views;
using Android.Content;
using Android.Net.Wifi;
using System;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;

namespace RMSWrapper;

[Activity(
    Label = "@string/app_name",
    MainLauncher = true,
    Theme = "@android:style/Theme.NoTitleBar.Fullscreen",
    ConfigurationChanges = Android.Content.PM.ConfigChanges.Orientation | 
                           Android.Content.PM.ConfigChanges.ScreenSize | 
                           Android.Content.PM.ConfigChanges.SmallestScreenSize | 
                           Android.Content.PM.ConfigChanges.ScreenLayout)]
public class MainActivity : Activity
{
    private WebView? _webView;
    private LinearLayout? _setupLayout;
    private EditText? _urlInput;
    private Button? _connectBtn;
    private TextView? _errorText;
    private ProgressBar? _progressBar;
    private ISharedPreferences? _sharedPreferences;
    private WifiManager.MulticastLock? _multicastLock;

    private const string PREFS_FILE = "secure_rms_prefs";
    private const string KEY_SAVED_URL = "saved_rms_url";
    private const string KEY_TUNNEL_URL = "saved_rms_tunnel_url";
    private const string KEY_UI_VERSION = "active_ui_version";
    private const int DISCOVERY_PORT = 8089;
    private const string ASSET_HOST = "appassets.androidplatform.net";

    protected override void OnCreate(Bundle? savedInstanceState)
    {
        base.OnCreate(savedInstanceState);

        Window?.SetFlags(WindowManagerFlags.HardwareAccelerated, WindowManagerFlags.HardwareAccelerated);

        Window!.DecorView.SystemUiVisibility = (StatusBarVisibility)(
            SystemUiFlags.ImmersiveSticky |
            SystemUiFlags.HideNavigation |
            SystemUiFlags.Fullscreen |
            SystemUiFlags.LayoutHideNavigation |
            SystemUiFlags.LayoutFullscreen |
            SystemUiFlags.LayoutStable
        );

        if (Build.VERSION.SdkInt >= BuildVersionCodes.P)
        {
            try
            {
                Window!.Attributes!.LayoutInDisplayCutoutMode = LayoutInDisplayCutoutMode.ShortEdges;
            }
            catch { }
        }

        SetContentView(Resource.Layout.activity_main);

        _webView = FindViewById<WebView>(Resource.Id.webview);
        _setupLayout = FindViewById<LinearLayout>(Resource.Id.setupLayout);
        _urlInput = FindViewById<EditText>(Resource.Id.urlInput);
        _connectBtn = FindViewById<Button>(Resource.Id.connectBtn);
        _errorText = FindViewById<TextView>(Resource.Id.errorText);
        _progressBar = FindViewById<ProgressBar>(Resource.Id.progressBar);

        _sharedPreferences = GetSharedPreferences(PREFS_FILE, FileCreationMode.Private);

        SetupWebView();

        string savedUrl = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
        if (!string.IsNullOrEmpty(savedUrl) && _urlInput != null)
        {
            _urlInput.Text = savedUrl;
        }

        _connectBtn!.Click += (s, e) =>
        {
            string url = _urlInput!.Text?.Trim() ?? "";
            if (string.IsNullOrEmpty(url))
            {
                StartAutoDiscovery(force: true);
                return;
            }

            if (!url.StartsWith("http://") && !url.StartsWith("https://"))
            {
                url = "http://" + url;
            }

            try
            {
                var uri = new Uri(url);
                if (uri.Port == 80 && !url.Contains(":80"))
                {
                    url = $"{uri.Scheme}://{uri.Host}:8080{uri.PathAndQuery}".TrimEnd('/');
                }
            }
            catch { }

            SaveServerUrl(url);
            LaunchAppWithServer(url);
        };

        // Start Auto-Discovery immediately
        StartAutoDiscovery(force: false);
    }

    private void SetupWebView()
    {
        if (_webView == null) return;

        var settings = _webView.Settings;
        settings.JavaScriptEnabled = true;
        settings.DomStorageEnabled = true;
        settings.DatabaseEnabled = true;
        settings.SetSupportMultipleWindows(false);
        settings.MediaPlaybackRequiresUserGesture = false;
        settings.UseWideViewPort = true;
        settings.LoadWithOverviewMode = true;
        settings.CacheMode = CacheModes.Default;
        settings.MixedContentMode = MixedContentHandling.AlwaysAllow;

        if (Build.VERSION.SdkInt >= BuildVersionCodes.M)
        {
            settings.OffscreenPreRaster = true;
        }

        _webView.SetLayerType(LayerType.Hardware, null);
        _webView.SetWebChromeClient(new RMSWebChromeClient());
        _webView.SetWebViewClient(new RMSWebViewClient(this));
    }

    private void StartAutoDiscovery(bool force)
    {
        RunOnUiThread(() =>
        {
            _setupLayout!.Visibility = ViewStates.Visible;
            _webView!.Visibility = ViewStates.Gone;
            _progressBar!.Visibility = ViewStates.Visible;
            _errorText!.Visibility = ViewStates.Visible;
            _errorText.Text = "Discovering RMS Station on Wi-Fi...";
        });

        Task.Run(async () =>
        {
            string? foundServer = await DiscoverServerAsync(force);

            RunOnUiThread(() =>
            {
                if (!string.IsNullOrEmpty(foundServer))
                {
                    _progressBar!.Visibility = ViewStates.Gone;
                    _errorText!.Visibility = ViewStates.Gone;
                    SaveServerUrl(foundServer);
                    LaunchAppWithServer(foundServer);
                }
                else
                {
                    _progressBar!.Visibility = ViewStates.Gone;
                    _errorText!.Visibility = ViewStates.Visible;
                    _errorText.Text = "Could not reach Main Station. Enter Server IP or tap Connect to retry.";
                    string saved = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
                    if (!string.IsNullOrEmpty(saved) && _urlInput != null)
                    {
                        _urlInput.Text = saved;
                    }
                }
            });
        });
    }

    private async Task<string?> DiscoverServerAsync(bool forceIgnoreSaved)
    {
        string saved = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
        string tunnel = _sharedPreferences?.GetString(KEY_TUNNEL_URL, "") ?? "";

        // 1. Try saved server first if not forcing rediscovery (ultra-fast < 400ms)
        if (!forceIgnoreSaved && !string.IsNullOrEmpty(saved))
        {
            if (await PingServerAsync(saved, 500))
            {
                Android.Util.Log.Info("RMS", $"Saved server {saved} responded OK");
                return saved;
            }
        }

        // 2. UDP Broadcast Discovery on LAN (Port 8089)
        string? udpDiscovered = await QueryUdpBroadcastAsync();
        if (!string.IsNullOrEmpty(udpDiscovered))
        {
            Android.Util.Log.Info("RMS", $"Discovered server via UDP: {udpDiscovered}");
            return udpDiscovered;
        }

        // 3. Fallback: Saved server with longer timeout
        if (!string.IsNullOrEmpty(saved) && await PingServerAsync(saved, 1500))
        {
            return saved;
        }

        // 4. Remote Cloudflare Tunnel fallback (if away from restaurant Wi-Fi)
        if (!string.IsNullOrEmpty(tunnel) && await PingServerAsync(tunnel, 2500))
        {
            Android.Util.Log.Info("RMS", $"Connected via remote tunnel: {tunnel}");
            return tunnel;
        }

        return null;
    }

    private async Task<string?> QueryUdpBroadcastAsync()
    {
        try
        {
            AcquireMulticastLock();

            using var udp = new UdpClient();
            udp.EnableBroadcast = true;
            udp.Client.ReceiveTimeout = 1500;
            udp.Client.SendTimeout = 1000;

            byte[] pingData = Encoding.UTF8.GetBytes("RMS_DISCOVER");
            var broadcastEp = new IPEndPoint(IPAddress.Broadcast, DISCOVERY_PORT);
            await udp.SendAsync(pingData, pingData.Length, broadcastEp);

            using var cts = new CancellationTokenSource(1500);
            var receiveTask = udp.ReceiveAsync();
            var completedTask = await Task.WhenAny(receiveTask, Task.Delay(1500, cts.Token));

            if (completedTask == receiveTask)
            {
                var result = await receiveTask;
                string json = Encoding.UTF8.GetString(result.Buffer);
                using var doc = JsonDocument.Parse(json);
                var root = doc.RootElement;

                string ip = root.GetProperty("ip").GetString() ?? "";
                int port = root.GetProperty("port").GetInt32();
                if (port == 0) port = 8080;

                if (!string.IsNullOrEmpty(ip) && ip != "127.0.0.1")
                {
                    if (root.TryGetProperty("tunnel_url", out var tElem))
                    {
                        string tUrl = tElem.GetString() ?? "";
                        if (!string.IsNullOrEmpty(tUrl))
                        {
                            SaveTunnelUrl(tUrl);
                        }
                    }
                    return $"http://{ip}:{port}";
                }
            }
        }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"UDP broadcast discovery warning: {ex.Message}");
        }
        finally
        {
            ReleaseMulticastLock();
        }
        return null;
    }

    private async Task<bool> PingServerAsync(string serverUrl, int timeoutMs)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(timeoutMs) };
            string checkUrl = serverUrl.TrimEnd('/') + "/api/v1/ui/version";
            var resp = await client.GetAsync(checkUrl);
            return resp.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    private void AcquireMulticastLock()
    {
        try
        {
            var wifi = (WifiManager?)GetSystemService(WifiService);
            if (wifi != null)
            {
                _multicastLock = wifi.CreateMulticastLock("RMS_DISCOVERY_LOCK");
                _multicastLock.SetReferenceCounted(true);
                _multicastLock.Acquire();
            }
        }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"Multicast lock error: {ex.Message}");
        }
    }

    private void ReleaseMulticastLock()
    {
        try
        {
            if (_multicastLock != null && _multicastLock.IsHeld)
            {
                _multicastLock.Release();
                _multicastLock = null;
            }
        }
        catch { }
    }

    public void LaunchAppWithServer(string serverUrl)
    {
        serverUrl = serverUrl.TrimEnd('/');
        SaveServerUrl(serverUrl);

        RunOnUiThread(() =>
        {
            _setupLayout!.Visibility = ViewStates.Gone;
            _webView!.Visibility = ViewStates.Visible;
            _progressBar!.Visibility = ViewStates.Visible;

            string encodedServer = System.Net.WebUtility.UrlEncode(serverUrl);
            // Load embedded UI instantly from local appassets origin
            _webView.LoadUrl($"http://{ASSET_HOST}/index.html?server={encodedServer}");
        });

        // Check for OTA updates quietly in background
        Task.Run(() => CheckForOTAUpdates(serverUrl));
    }

    public WebResourceResponse? OpenAssetResponse(string relativePath)
    {
        try
        {
            // Clean path of query parameters and leading slashes
            string cleanPath = relativePath.Split('?')[0].TrimStart('/');
            if (string.IsNullOrEmpty(cleanPath)) cleanPath = "index.html";

            // 1. Check for downloaded OTA update in internal app files
            string activeOtaDir = GetActiveOtaDirectory();
            if (!string.IsNullOrEmpty(activeOtaDir))
            {
                string localFile = Path.Combine(activeOtaDir, cleanPath.Replace('/', Path.DirectorySeparatorChar));
                if (File.Exists(localFile))
                {
                    var fileStream = File.OpenRead(localFile);
                    string mime = GetMimeType(cleanPath);
                    string? encoding = IsTextMime(mime) ? "UTF-8" : null;
                    var headers = new Dictionary<string, string>
                    {
                        { "Access-Control-Allow-Origin", "*" },
                        { "Cache-Control", "no-cache" }
                    };
                    return new WebResourceResponse(mime, encoding, 200, "OK", headers, fileStream);
                }
            }

            // 2. Fallback to embedded APK assets
            string assetPath = cleanPath.Replace('\\', '/');
            var assetStream = Assets?.Open(assetPath);
            if (assetStream != null)
            {
                string mime = GetMimeType(cleanPath);
                string? encoding = IsTextMime(mime) ? "UTF-8" : null;
                var headers = new Dictionary<string, string>
                {
                    { "Access-Control-Allow-Origin", "*" },
                    { "Cache-Control", "no-cache" }
                };
                return new WebResourceResponse(mime, encoding, 200, "OK", headers, assetStream);
            }
        }
        catch
        {
            // Not found in local assets; return null to allow normal WebView handling
        }
        return null;
    }

    public WebResourceResponse? ProxyRequestToServer(IWebResourceRequest request)
    {
        try
        {
            string serverUrl = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
            if (string.IsNullOrEmpty(serverUrl) || request.Url == null) return null;

            string targetUrl = serverUrl.TrimEnd('/') + request.Url.Path;
            if (!string.IsNullOrEmpty(request.Url.Query))
            {
                targetUrl += "?" + request.Url.Query;
            }

            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };
            var method = new HttpMethod(request.Method ?? "GET");
            using var httpRequest = new HttpRequestMessage(method, targetUrl);

            if (request.RequestHeaders != null)
            {
                foreach (var header in request.RequestHeaders)
                {
                    if (header.Key.Equals("Host", StringComparison.OrdinalIgnoreCase)) continue;
                    httpRequest.Headers.TryAddWithoutValidation(header.Key, header.Value);
                }
            }

            var response = client.SendAsync(httpRequest).GetAwaiter().GetResult();
            var stream = response.Content.ReadAsStreamAsync().GetAwaiter().GetResult();
            string mime = response.Content.Headers.ContentType?.MediaType ?? "application/octet-stream";
            string? encoding = IsTextMime(mime) ? "UTF-8" : null;

            var responseHeaders = new Dictionary<string, string>
            {
                { "Access-Control-Allow-Origin", "*" },
                { "Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS, PATCH" },
                { "Access-Control-Allow-Headers", "*" }
            };

            return new WebResourceResponse(mime, encoding, (int)response.StatusCode, response.ReasonPhrase ?? "OK", responseHeaders, stream);
        }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"Proxy error: {ex.Message}");
            return null;
        }
    }

    private string GetActiveOtaDirectory()
    {
        string activeVersion = _sharedPreferences?.GetString(KEY_UI_VERSION, "") ?? "";
        if (string.IsNullOrEmpty(activeVersion)) return "";

        string path = Path.Combine(FilesDir?.AbsolutePath ?? "", "ui_updates", activeVersion);
        return Directory.Exists(path) ? path : "";
    }

    private async Task CheckForOTAUpdates(string serverUrl)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(8) };
            string verUrl = serverUrl.TrimEnd('/') + "/api/v1/ui/version";
            var resp = await client.GetAsync(verUrl);
            if (!resp.IsSuccessStatusCode) return;

            string json = await resp.Content.ReadAsStringAsync();
            using var doc = JsonDocument.Parse(json);
            string serverVer = doc.RootElement.GetProperty("version").GetString() ?? "";

            string localVer = _sharedPreferences?.GetString(KEY_UI_VERSION, "") ?? "";
            if (string.IsNullOrEmpty(serverVer) || serverVer == localVer)
            {
                return; // Up to date
            }

            Android.Util.Log.Info("RMS", $"New UI version available: {serverVer} (local: {localVer}) - Downloading bundle...");

            // Download latest UI bundle zip
            string bundleUrl = serverUrl.TrimEnd('/') + "/api/v1/ui/bundle";
            var bundleResp = await client.GetAsync(bundleUrl);
            if (!bundleResp.IsSuccessStatusCode) return;

            byte[] zipBytes = await bundleResp.Content.ReadAsByteArrayAsync();

            string stagingDir = Path.Combine(FilesDir?.AbsolutePath ?? "", "ui_staging");
            if (Directory.Exists(stagingDir)) Directory.Delete(stagingDir, true);
            Directory.CreateDirectory(stagingDir);

            using (var ms = new MemoryStream(zipBytes))
            using (var archive = new ZipArchive(ms, ZipArchiveMode.Read))
            {
                archive.ExtractToDirectory(stagingDir);
            }

            // Verify index.html exists in downloaded package
            if (!File.Exists(Path.Combine(stagingDir, "index.html")))
            {
                Android.Util.Log.Warn("RMS", "OTA bundle invalid: index.html missing");
                Directory.Delete(stagingDir, true);
                return;
            }

            string targetDir = Path.Combine(FilesDir?.AbsolutePath ?? "", "ui_updates", serverVer);
            if (Directory.Exists(targetDir)) Directory.Delete(targetDir, true);

            var parent = Path.GetDirectoryName(targetDir);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
            {
                Directory.CreateDirectory(parent);
            }

            Directory.Move(stagingDir, targetDir);

            // Clean up previous version directories to keep storage lean
            try
            {
                if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent))
                {
                    foreach (var oldDir in Directory.GetDirectories(parent))
                    {
                        if (!oldDir.EndsWith(serverVer, StringComparison.OrdinalIgnoreCase))
                        {
                            Directory.Delete(oldDir, true);
                        }
                    }
                }
            }
            catch { }

            _sharedPreferences?.Edit()?.PutString(KEY_UI_VERSION, serverVer)?.Apply();
            Android.Util.Log.Info("RMS", $"OTA UI update {serverVer} installed successfully! Ready for next launch.");
        }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"OTA update check exception: {ex.Message}");
        }
    }

    public void InjectServerConfig(WebView? view, string serverUrl)
    {
        if (view == null || string.IsNullOrEmpty(serverUrl)) return;
        RunOnUiThread(() =>
        {
            try
            {
                string js = $"window.__RMS_SERVER_URL__ = '{serverUrl}'; try {{ localStorage.setItem('rms_server_url', '{serverUrl}'); }} catch(e) {{}}";
                view.EvaluateJavascript(js, null);
            }
            catch { }
        });
    }

    public void OnPageFinished()
    {
        RunOnUiThread(() =>
        {
            _progressBar!.Visibility = ViewStates.Gone;
        });
    }

    public void ShowError(string message)
    {
        RunOnUiThread(() =>
        {
            _progressBar!.Visibility = ViewStates.Gone;
            _webView!.Visibility = ViewStates.Gone;
            _setupLayout!.Visibility = ViewStates.Visible;
            _errorText!.Text = message;
            _errorText.Visibility = ViewStates.Visible;

            string saved = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
            if (!string.IsNullOrEmpty(saved) && _urlInput != null)
            {
                _urlInput.Text = saved;
            }
        });
    }

    private void SaveServerUrl(string url)
    {
        _sharedPreferences?.Edit()?.PutString(KEY_SAVED_URL, url)?.Apply();
    }

    private void SaveTunnelUrl(string url)
    {
        _sharedPreferences?.Edit()?.PutString(KEY_TUNNEL_URL, url)?.Apply();
    }

    private static bool IsTextMime(string mime) =>
        mime.StartsWith("text/") || 
        mime == "application/javascript" || 
        mime == "application/json" || 
        mime == "image/svg+xml";

    private static string GetMimeType(string path)
    {
        string ext = Path.GetExtension(path).ToLowerInvariant();
        return ext switch
        {
            ".html" or ".htm" => "text/html",
            ".js" or ".mjs" => "application/javascript",
            ".css" => "text/css",
            ".json" => "application/json",
            ".svg" => "image/svg+xml",
            ".png" => "image/png",
            ".jpg" or ".jpeg" => "image/jpeg",
            ".webp" => "image/webp",
            ".ico" => "image/x-icon",
            ".woff" => "font/woff",
            ".woff2" => "font/woff2",
            ".ttf" => "font/ttf",
            ".mp3" => "audio/mpeg",
            ".wav" => "audio/wav",
            _ => "application/octet-stream"
        };
    }

    public override void OnBackPressed()
    {
        if (_webView != null && _webView.Visibility == ViewStates.Visible && _webView.CanGoBack())
        {
            _webView.GoBack();
        }
        else
        {
            new AlertDialog.Builder(this)
                .SetTitle("Exit RMS")
                .SetMessage("Are you sure you want to exit the POS?")
                .SetPositiveButton("Exit", (s, e) => Finish())
                .SetNegativeButton("Stay", (s, e) => { })
                .Show();
        }
    }
}

public class RMSWebChromeClient : WebChromeClient
{
    public override bool OnConsoleMessage(ConsoleMessage? consoleMessage)
    {
        if (consoleMessage != null)
        {
            Android.Util.Log.Info("RMS_WebView", $"[{consoleMessage.InvokeMessageLevel()}] {consoleMessage.Message()} -- From line {consoleMessage.LineNumber()} of {consoleMessage.SourceId()}");
        }
        return base.OnConsoleMessage(consoleMessage);
    }
}

public class RMSWebViewClient : WebViewClient
{
    private readonly MainActivity _activity;

    public RMSWebViewClient(MainActivity activity)
    {
        _activity = activity;
    }

    public override WebResourceResponse? ShouldInterceptRequest(WebView? view, IWebResourceRequest? request)
    {
        if (request?.Url != null)
        {
            var uri = request.Url;
            string host = uri.Host ?? "";

            // Intercept all requests aimed at our local virtual asset origin:
            // http://appassets.androidplatform.net/...
            if (string.Equals(host, "appassets.androidplatform.net", StringComparison.OrdinalIgnoreCase))
            {
                string path = uri.Path?.TrimStart('/') ?? "";
                if (path.StartsWith("assets/")) path = path.Substring(7);
                if (string.IsNullOrEmpty(path)) path = "index.html";

                if (path.StartsWith("api/") || path.StartsWith("media/") || path == "health")
                {
                    var proxyResp = _activity.ProxyRequestToServer(request);
                    if (proxyResp != null) return proxyResp;
                }

                var resp = _activity.OpenAssetResponse(path);
                if (resp != null) return resp;
            }
        }

        return base.ShouldInterceptRequest(view, request);
    }

    public override void OnPageStarted(WebView? view, string? url, Android.Graphics.Bitmap? favicon)
    {
        base.OnPageStarted(view, url, favicon);
        string serverUrl = _activity.GetSharedPreferences("secure_rms_prefs", FileCreationMode.Private)?.GetString("saved_rms_url", "") ?? "";
        if (!string.IsNullOrEmpty(serverUrl))
        {
            _activity.InjectServerConfig(view, serverUrl);
        }
    }

    public override void OnPageFinished(WebView? view, string? url)
    {
        base.OnPageFinished(view, url);
        string serverUrl = _activity.GetSharedPreferences("secure_rms_prefs", FileCreationMode.Private)?.GetString("saved_rms_url", "") ?? "";
        if (!string.IsNullOrEmpty(serverUrl))
        {
            _activity.InjectServerConfig(view, serverUrl);
        }
        _activity.OnPageFinished();
    }

    public override void OnReceivedError(WebView? view, IWebResourceRequest? request, WebResourceError? error)
    {
        base.OnReceivedError(view, request, error);
        if (request != null && request.IsForMainFrame && error != null)
        {
            _activity.ShowError($"Connection error: {error.Description}");
        }
    }

    public override void OnReceivedHttpError(WebView? view, IWebResourceRequest? request, WebResourceResponse? errorResponse)
    {
        base.OnReceivedHttpError(view, request, errorResponse);
        if (request != null && request.IsForMainFrame && errorResponse != null && errorResponse.StatusCode >= 400)
        {
            _activity.ShowError($"Server Error: HTTP {errorResponse.StatusCode}");
        }
    }
}