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
using Stopwatch = System.Diagnostics.Stopwatch;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Linq;
using Java.Interop;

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
    private Button? _serverSetupBtn;
    private TextView? _errorText;
    private ProgressBar? _progressBar;
    private ISharedPreferences? _sharedPreferences;
    private WifiManager.MulticastLock? _multicastLock;
    private bool _isAuthenticated;
    private string _lastLoadedUrl = "";
    private int _linksRefreshGeneration;
    private int _nativeTestGeneration;
    private int _nativeConfigBusy;
    private bool _rendererRecoveryInProgress;
    private DateTime _lastRendererRecoveryUtc = DateTime.MinValue;
    private const int FileChooserRequestCode = 4201;
    private IValueCallback? _filePathCallback;

    // Incremented whenever the user connects manually or a new discovery run
    // starts. A stale background discovery result must never replace the URL
    // the user just typed.
    private int _navigationGeneration;

    private const string PREFS_FILE = "secure_rms_prefs";
    private const string KEY_SAVED_URL = "saved_rms_url";
    private const string KEY_TUNNEL_URL = "saved_rms_tunnel_url";
    private const string KEY_LAN_URL = "saved_rms_lan_url";
    private const string KEY_PEER_URL = "saved_rms_peer_url";
    private const string KEY_PEER_TOKEN = "saved_rms_peer_token";
    private const string KEY_ACTIVE_MODE = "saved_rms_active_mode";
    private const string KEY_UI_VERSION = "active_ui_version";
    private const string KEY_OTA_APK_VERSION = "ota_apk_version_code";
    private const int DISCOVERY_PORT = 8089;
    private const int DISCOVERY_WAIT_MS = 1100;
    private const int PROBE_LAN_TIMEOUT_MS = 1000;
    private const int PROBE_PEER_TIMEOUT_MS = 1200;
    private const int PROBE_TUNNEL_TIMEOUT_MS = 2500;
    private const string ASSET_HOST = "appassets.androidplatform.net";

    // A route to the server. LAN=0, uj-peer=1, Cloudflare=2. Lower wins.
    private sealed class ServerEndpoint
    {
        public string Url = "";
        public string PeerToken = "";
        public int Priority;
        public string Label = "";

        public bool IsPeer => !string.IsNullOrEmpty(PeerToken);
        public string FullUrl => IsPeer
            ? Url.TrimEnd('/') + "/?token=" + Uri.EscapeDataString(PeerToken)
            : Url;
    }

    private sealed class DiscoveryBeacon
    {
        public string LanUrl = "";
        public string PeerUrl = "";
        public string CloudflareUrl = "";
    }

    private sealed class EndpointProbe
    {
        public ServerEndpoint Endpoint = new();
        public Task<bool> Task = System.Threading.Tasks.Task.FromResult(false);
    }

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
        _serverSetupBtn = FindViewById<Button>(Resource.Id.btnServerSetup);
        _errorText = FindViewById<TextView>(Resource.Id.errorText);
        _progressBar = FindViewById<ProgressBar>(Resource.Id.progressBar);

        _sharedPreferences = GetSharedPreferences(PREFS_FILE, FileCreationMode.Private);

        // Drop UI bundles downloaded by an older APK. Otherwise the old
        // boot.js/API wrapper keeps overriding the fixes embedded in this build.
        InvalidateStaleOta();

        SetupWebView();

        string savedUrl = GetDisplayedSavedUrl();
        if (!string.IsNullOrEmpty(savedUrl) && _urlInput != null)
        {
            _urlInput.Text = savedUrl;
        }

        _serverSetupBtn!.Click += (s, e) => ShowServerSetup();

        _connectBtn!.Click += async (s, e) =>
        {
            string url = _urlInput!.Text?.Trim() ?? "";
            if (string.IsNullOrEmpty(url))
            {
                StartAutoDiscovery(force: true);
                return;
            }

            ServerEndpoint? endpoint = ParseEndpoint(url, null, "manual");
            if (endpoint == null)
            {
                _errorText!.Visibility = ViewStates.Visible;
                _errorText.Text = "Invalid address. Enter a LAN IP, a uj-peer link with ?token=..., or a Cloudflare URL.";
                return;
            }
            if (endpoint.Priority == 1 && !endpoint.IsPeer)
            {
                _errorText!.Visibility = ViewStates.Visible;
                _errorText.Text = "The uj-peer link needs its access token. Paste the full link ending in ?token=...";
                return;
            }

            // Invalidate any background discovery already in flight before
            // the (possibly slow) manual health check starts.
            int connectGeneration = ++_navigationGeneration;
            _connectBtn.Enabled = false;
            _progressBar!.Visibility = ViewStates.Visible;
            _errorText!.Visibility = ViewStates.Visible;
            _errorText.Text = "Connecting to RMS Station...";

            bool reachable = await Task.Run(() => PingServerAsync(endpoint, 12000));
            _connectBtn.Enabled = true;
            _progressBar.Visibility = ViewStates.Gone;

            if (connectGeneration != _navigationGeneration) return;
            if (!reachable)
            {
                _errorText.Text = "Could not reach that server. Check the Wi-Fi/LAN address, the full uj-peer link with ?token=..., or the live Cloudflare URL.";
                return;
            }

            LaunchAppWithServer(endpoint);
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

        // Disable native WebView viewport zoom so single-finger tap-and-drag zoom
        // cannot hijack scrolling/navigation. Two-finger pinch in/out is handled
        // in JavaScript (initPinchUIResize) via --ui-font-scale to resize UI text/icons.
        settings.SetSupportZoom(false);
        settings.BuiltInZoomControls = false;
        settings.DisplayZoomControls = false;

        if (Build.VERSION.SdkInt >= BuildVersionCodes.M)
        {
            settings.OffscreenPreRaster = true;
        }

        _webView.SetLayerType(LayerType.Hardware, null);
        _webView.SetWebChromeClient(new RMSWebChromeClient(this));
        _webView.SetWebViewClient(new RMSWebViewClient(this));
        _webView.AddJavascriptInterface(new RMSNativeBridge(this), "RMSNativeBridge");
    }

    internal bool HandleShowFileChooser(IValueCallback? filePathCallback, WebChromeClient.FileChooserParams? fileChooserParams)
    {
        if (filePathCallback == null) return false;

        if (_filePathCallback != null)
        {
            try { _filePathCallback.OnReceiveValue(null); } catch { }
            _filePathCallback = null;
        }
        _filePathCallback = filePathCallback;

        try
        {
            var acceptTypes = fileChooserParams?.GetAcceptTypes() ?? Array.Empty<string>();
            bool allowMultiple = fileChooserParams != null && (int)fileChooserParams.Mode == 1;

            bool wantsImagesOnly = false;
            bool wantsGenericOrDoc = false;
            foreach (var raw in acceptTypes)
            {
                if (string.IsNullOrWhiteSpace(raw)) continue;
                var t = raw.Trim().ToLowerInvariant();
                if (t.StartsWith("image/"))
                {
                    wantsImagesOnly = true;
                }
                else
                {
                    wantsGenericOrDoc = true;
                }
            }
            if (wantsGenericOrDoc) wantsImagesOnly = false;

            if (wantsImagesOnly)
            {
                var getContentIntent = new Intent(Intent.ActionGetContent);
                getContentIntent.AddCategory(Intent.CategoryOpenable);
                getContentIntent.SetType("image/*");
                getContentIntent.AddFlags(ActivityFlags.GrantReadUriPermission);
                if (allowMultiple) getContentIntent.PutExtra(Intent.ExtraAllowMultiple, true);

                var initialIntents = new System.Collections.Generic.List<IParcelable>();

                if (Android.OS.Build.VERSION.SdkInt >= Android.OS.BuildVersionCodes.Tiramisu)
                {
                    var photoPicker = new Intent("android.provider.action.PICK_IMAGES");
                    photoPicker.SetType("image/*");
                    initialIntents.Add(photoPicker);
                }

                var galleryIntent = new Intent(Intent.ActionPick);
                galleryIntent.SetDataAndType(Android.Provider.MediaStore.Images.Media.ExternalContentUri, "image/*");
                galleryIntent.AddFlags(ActivityFlags.GrantReadUriPermission);
                initialIntents.Add(galleryIntent);

                var chooser = Intent.CreateChooser(getContentIntent, "Select Photo or Image");
                if (chooser != null && initialIntents.Count > 0)
                {
                    chooser.PutExtra(Intent.ExtraInitialIntents, initialIntents.ToArray());
                }
                StartActivityForResult(chooser ?? getContentIntent, FileChooserRequestCode);
                return true;
            }
            else
            {
                var openDocIntent = new Intent(Intent.ActionOpenDocument);
                openDocIntent.AddCategory(Intent.CategoryOpenable);
                openDocIntent.SetType("*/*");
                openDocIntent.AddFlags(ActivityFlags.GrantReadUriPermission | ActivityFlags.GrantPersistableUriPermission);
                if (allowMultiple) openDocIntent.PutExtra(Intent.ExtraAllowMultiple, true);

                try
                {
                    StartActivityForResult(openDocIntent, FileChooserRequestCode);
                    return true;
                }
                catch (ActivityNotFoundException)
                {
                    var fallback = new Intent(Intent.ActionGetContent);
                    fallback.AddCategory(Intent.CategoryOpenable);
                    fallback.SetType("*/*");
                    fallback.AddFlags(ActivityFlags.GrantReadUriPermission);
                    if (allowMultiple) fallback.PutExtra(Intent.ExtraAllowMultiple, true);
                    StartActivityForResult(Intent.CreateChooser(fallback, "Select Document or File") ?? fallback, FileChooserRequestCode);
                    return true;
                }
            }
        }
        catch (Exception ex)
        {
            Android.Util.Log.Error("RMS_WebView", $"HandleShowFileChooser failed: {ex.Message}");
            try { _filePathCallback?.OnReceiveValue(null); } catch { }
            _filePathCallback = null;
            return false;
        }
    }

    protected override void OnActivityResult(int requestCode, Result resultCode, Intent? data)
    {
        base.OnActivityResult(requestCode, resultCode, data);
        if (requestCode != FileChooserRequestCode) return;

        var callback = _filePathCallback;
        _filePathCallback = null;
        if (callback == null) return;

        try
        {
            if (resultCode != Result.Ok || data == null)
            {
                callback.OnReceiveValue(null);
                return;
            }

            var uris = new System.Collections.Generic.List<Android.Net.Uri>();
            var clip = data.ClipData;
            if (clip != null && clip.ItemCount > 0)
            {
                for (int i = 0; i < clip.ItemCount; i++)
                {
                    var u = clip.GetItemAt(i)?.Uri;
                    if (u != null) uris.Add(u);
                }
            }
            else if (data.Data != null)
            {
                uris.Add(data.Data);
            }
            else
            {
                var parsed = WebChromeClient.FileChooserParams.ParseResult((int)resultCode, data);
                if (parsed != null && parsed.Length > 0)
                {
                    uris.AddRange(parsed);
                }
            }

            callback.OnReceiveValue(uris.Count > 0 ? uris.ToArray() : null);
        }
        catch (Exception ex)
        {
            Android.Util.Log.Error("RMS_WebView", $"OnActivityResult file chooser failed: {ex.Message}");
            try { callback.OnReceiveValue(null); } catch { }
        }
    }

    private static string ExtractDigits(string? raw)
    {
        if (string.IsNullOrEmpty(raw)) return "";
        var sb = new System.Text.StringBuilder(raw.Length);
        foreach (char c in raw)
        {
            if (c >= '0' && c <= '9') sb.Append(c);
        }
        return sb.ToString();
    }

    private bool IsPackageInstalled(string packageName)
    {
        if (PackageManager == null || string.IsNullOrEmpty(packageName)) return false;
        try
        {
#pragma warning disable CA1422
            PackageManager.GetPackageInfo(packageName, (Android.Content.PM.PackageInfoFlags)0);
#pragma warning restore CA1422
            return true;
        }
        catch
        {
            return false;
        }
    }

    private string? ResolveMainWhatsAppPackage()
    {
        if (IsPackageInstalled("com.whatsapp")) return "com.whatsapp";
        if (IsPackageInstalled("com.whatsapp.w4b")) return "com.whatsapp.w4b";
        return null;
    }

    private Intent? TryBuildDirectWhatsAppCallIntent(string digits, bool isVideo, string targetPackage)
    {
        try
        {
            if (Android.OS.Build.VERSION.SdkInt >= Android.OS.BuildVersionCodes.M &&
                CheckSelfPermission(Android.Manifest.Permission.ReadContacts) != Android.Content.PM.Permission.Granted)
            {
                return null;
            }
            var dataUri = Android.Provider.ContactsContract.Data.ContentUri;
            if (ContentResolver == null || dataUri == null || string.IsNullOrEmpty(digits)) return null;

            string mime = isVideo
                ? "vnd.android.cursor.item/vnd.com.whatsapp.video.call"
                : "vnd.android.cursor.item/vnd.com.whatsapp.voip.call";
            string targetTail = digits.Length > 9 ? digits.Substring(digits.Length - 9) : digits;

            using var cursor = ContentResolver.Query(
                dataUri,
                new[] { "_id", "data1" },
                "mimetype = ?",
                new[] { mime },
                null);
            if (cursor == null) return null;

            while (cursor.MoveToNext())
            {
                long rowId = cursor.GetLong(0);
                string rowDigits = ExtractDigits(cursor.IsNull(1) ? "" : cursor.GetString(1));
                if (string.IsNullOrEmpty(rowDigits)) continue;
                string rowTail = rowDigits.Length > 9 ? rowDigits.Substring(rowDigits.Length - 9) : rowDigits;
                if (string.Equals(rowDigits, digits, StringComparison.Ordinal) ||
                    string.Equals(rowTail, targetTail, StringComparison.Ordinal))
                {
                    var callUri = ContentUris.WithAppendedId(dataUri, rowId);
                    var callIntent = new Intent(Intent.ActionView);
                    callIntent.SetDataAndType(callUri, mime);
                    callIntent.SetPackage(targetPackage);
                    callIntent.AddFlags(ActivityFlags.NewTask);
                    if (PackageManager?.ResolveActivity(callIntent, 0) != null)
                    {
                        return callIntent;
                    }
                }
            }
        }
        catch (Exception ex)
        {
            Android.Util.Log.Debug("RMS", $"Direct WhatsApp contact call lookup skipped: {ex.Message}");
        }
        return null;
    }

    internal string OpenWhatsAppCall(string? rawPhone, bool isVideo)
    {
        string digits = ExtractDigits(rawPhone);
        if (string.IsNullOrEmpty(digits)) return "invalid_phone";

        string? targetPkg = ResolveMainWhatsAppPackage();
        if (string.IsNullOrEmpty(targetPkg)) return "missing_whatsapp";

        var directCallIntent = TryBuildDirectWhatsAppCallIntent(digits, isVideo, targetPkg);
        if (directCallIntent != null)
        {
            RunOnUiThread(() =>
            {
                try { StartActivity(directCallIntent); }
                catch (Exception ex) { Android.Util.Log.Warn("RMS", $"Direct WhatsApp call start failed: {ex.Message}"); }
            });
            return "ok_call";
        }

        Intent? launchIntent = null;
        var deepLink = new Intent(Intent.ActionView, Android.Net.Uri.Parse($"whatsapp://send?phone={digits}"));
        deepLink.SetPackage(targetPkg);
        deepLink.AddFlags(ActivityFlags.NewTask);
        if (PackageManager?.ResolveActivity(deepLink, 0) != null)
        {
            launchIntent = deepLink;
        }
        else
        {
            var apiLink = new Intent(Intent.ActionView, Android.Net.Uri.Parse($"https://api.whatsapp.com/send?phone={digits}"));
            apiLink.SetPackage(targetPkg);
            apiLink.AddFlags(ActivityFlags.NewTask);
            if (PackageManager?.ResolveActivity(apiLink, 0) != null)
            {
                launchIntent = apiLink;
            }
            else
            {
                var webLink = new Intent(Intent.ActionView, Android.Net.Uri.Parse($"https://wa.me/{digits}"));
                webLink.AddFlags(ActivityFlags.NewTask);
                if (PackageManager?.ResolveActivity(webLink, 0) != null)
                {
                    launchIntent = webLink;
                }
            }
        }

        if (launchIntent == null) return "missing_whatsapp";

        RunOnUiThread(() =>
        {
            try
            {
                StartActivity(launchIntent);
            }
            catch (Exception ex)
            {
                Android.Util.Log.Error("RMS", $"OpenWhatsAppCall StartActivity failed: {ex.Message}");
            }
        });
        return "ok";
    }

    internal bool TryHandleExternalNavigation(string url)
    {
        try
        {
            var parsed = Android.Net.Uri.Parse(url);
            string scheme = (parsed?.Scheme ?? "").ToLowerInvariant();
            string host = (parsed?.Host ?? "").ToLowerInvariant();

            if (string.IsNullOrEmpty(scheme)) return false;

            if (scheme == "about" || scheme == "data" || scheme == "blob") return false;

            if (scheme == "http" || scheme == "https")
            {
                bool isWhatsAppWeb = host == "wa.me" || host == "api.whatsapp.com" || host == "chat.whatsapp.com" || host == "www.wa.me";
                if (!isWhatsAppWeb) return false;
            }

            if (scheme == "whatsapp")
            {
                string? phone = parsed?.GetQueryParameter("phone");
                if (!string.IsNullOrEmpty(phone) && OpenWhatsAppCall(phone, false) is "ok" or "ok_call")
                {
                    return true;
                }
                string? pkg = ResolveMainWhatsAppPackage();
                var waIntent = new Intent(Intent.ActionView, parsed);
                if (!string.IsNullOrEmpty(pkg)) waIntent.SetPackage(pkg);
                waIntent.AddFlags(ActivityFlags.NewTask);
                RunOnUiThread(() => { try { StartActivity(waIntent); } catch { } });
                return true;
            }

            if (scheme == "tel")
            {
                var dialIntent = new Intent(Intent.ActionDial, parsed);
                dialIntent.AddFlags(ActivityFlags.NewTask);
                RunOnUiThread(() => { try { StartActivity(dialIntent); } catch { } });
                return true;
            }

            if (scheme == "intent")
            {
                var parsedIntent = Intent.ParseUri(url, IntentUriType.Scheme);
                if (parsedIntent != null)
                {
                    parsedIntent.AddFlags(ActivityFlags.NewTask);
                    RunOnUiThread(() => { try { StartActivity(parsedIntent); } catch { } });
                }
                return true;
            }

            if (host == "wa.me" || host == "api.whatsapp.com" || host == "www.wa.me")
            {
                string? phone = parsed?.GetQueryParameter("phone");
                if (string.IsNullOrEmpty(phone))
                {
                    phone = ExtractDigits(parsed?.LastPathSegment);
                }
                if (!string.IsNullOrEmpty(phone) && OpenWhatsAppCall(phone, false) is "ok" or "ok_call")
                {
                    return true;
                }
            }

            var extIntent = new Intent(Intent.ActionView, parsed);
            extIntent.AddFlags(ActivityFlags.NewTask);
            RunOnUiThread(() => { try { StartActivity(extIntent); } catch { } });
            return true;
        }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS_WebView", $"TryHandleExternalNavigation failed for {url}: {ex.Message}");
            return !url.StartsWith("http", StringComparison.OrdinalIgnoreCase);
        }
    }

    private void StartAutoDiscovery(bool force)
    {
        int generation = ++_navigationGeneration;

        RunOnUiThread(() =>
        {
            _setupLayout!.Visibility = ViewStates.Visible;
            _webView!.Visibility = ViewStates.Gone;
            _serverSetupBtn!.Visibility = ViewStates.Gone;
            _progressBar!.Visibility = ViewStates.Visible;
            _errorText!.Visibility = ViewStates.Visible;
            _errorText.Text = "Discovering RMS Station on Wi-Fi...";
        });

        Task.Run(async () =>
        {
            ServerEndpoint? foundServer = await DiscoverServerAsync(force);

            RunOnUiThread(() =>
            {
                // The user may have tapped Connect while discovery was running.
                // Never let a late discovery result replace their chosen server.
                if (generation != _navigationGeneration) return;

                if (foundServer != null)
                {
                    _progressBar!.Visibility = ViewStates.Gone;
                    if (foundServer.Priority == 2)
                    {
                        // Cloudflare is internet-slower. Never auto-connect:
                        // require an explicit choice every app launch.
                        PromptForCloudflare(foundServer, generation);
                        return;
                    }
                    _errorText!.Visibility = ViewStates.Gone;
                    LaunchAppWithServer(foundServer);
                }
                else
                {
                    _progressBar!.Visibility = ViewStates.Gone;
                    _errorText!.Visibility = ViewStates.Visible;
                    _errorText.Text = "Could not reach Main Station. Enter a LAN, uj-peer (with token), or Cloudflare URL and tap Connect.";
                    string saved = GetDisplayedSavedUrl();
                    if (!string.IsNullOrEmpty(saved) && _urlInput != null)
                    {
                        _urlInput.Text = saved;
                    }
                }
            });
        });
    }

    private void PromptForCloudflare(ServerEndpoint endpoint, int generation)
    {
        if (IsFinishing || generation != _navigationGeneration) return;

        if (_serverSetupBtn != null) _serverSetupBtn.Visibility = ViewStates.Gone;
        if (_errorText != null)
        {
            _errorText.Visibility = ViewStates.Visible;
            _errorText.Text = "Only the Cloudflare tunnel answered. It is never selected automatically because it is slower.";
        }
        if (_urlInput != null) _urlInput.Text = endpoint.Url;

        new AlertDialog.Builder(this)
            .SetTitle("Use Cloudflare tunnel?")
            .SetMessage("LAN and uj-peer are not reachable. Cloudflare works over the internet and may be slower. Use it for this session?")
            .SetCancelable(false)
            .SetPositiveButton("Use Cloudflare", (s, e) =>
            {
                if (generation != _navigationGeneration) return;
                LaunchAppWithServer(endpoint);
            })
            .SetNegativeButton("Not now", (s, e) => ShowCloudflareFallback(endpoint, generation))
            .Show();
    }

    private void ShowCloudflareFallback(ServerEndpoint endpoint, int generation)
    {
        RunOnUiThread(() =>
        {
            if (generation != _navigationGeneration) return;
            if (_setupLayout != null) _setupLayout.Visibility = ViewStates.Visible;
            if (_webView != null) _webView.Visibility = ViewStates.Gone;
            if (_serverSetupBtn != null) _serverSetupBtn.Visibility = ViewStates.Gone;
            if (_progressBar != null) _progressBar.Visibility = ViewStates.Gone;
            if (_errorText != null)
            {
                _errorText.Visibility = ViewStates.Visible;
                _errorText.Text = "Cloudflare was not selected. The tunnel URL is filled in; tap Connect to approve it, or enter a LAN/uj-peer address.";
            }
            if (_urlInput != null) _urlInput.Text = endpoint.Url;
        });
    }

    private async Task<ServerEndpoint?> DiscoverServerAsync(bool forceIgnoreSaved)
    {
        // Cached links are useful when UDP is blocked (guest Wi-Fi/AP
        // isolation), but they are only fallbacks. Beacon links are added
        // after the short UDP wait and lower priority numbers always win.
        _ = forceIgnoreSaved;

        var probes = new List<EndpointProbe>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void AddCandidate(string? raw, string fallbackToken, int priority, string label)
        {
            ServerEndpoint? ep = ParseEndpoint(raw, priority, label, fallbackToken);
            if (ep == null) return;
            string key = ep.Url + "|" + ep.PeerToken;
            if (!seen.Add(key)) return;
            probes.Add(new EndpointProbe
            {
                Endpoint = ep,
                Task = PingServerAsync(ep, ProbeTimeoutFor(ep.Priority))
            });
        }

        string saved = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
        string savedPeerToken = _sharedPreferences?.GetString(KEY_PEER_TOKEN, "") ?? "";
        string lanCache = _sharedPreferences?.GetString(KEY_LAN_URL, "") ?? "";
        string peerCache = _sharedPreferences?.GetString(KEY_PEER_URL, "") ?? "";
        string tunnelCache = _sharedPreferences?.GetString(KEY_TUNNEL_URL, "") ?? "";

        if (!string.IsNullOrEmpty(saved))
        {
            int savedPriority = CachedPriority(saved, savedPeerToken);
            AddCandidate(saved, savedPriority == 1 ? savedPeerToken : "", savedPriority, "saved");
        }
        AddCandidate(lanCache, "", 0, "lan-cache");
        AddCandidate(peerCache, "", 1, "peer-cache");
        AddCandidate(tunnelCache, "", 2, "cloudflare-cache");

        // Start cached probes immediately, then listen briefly for a beacon.
        // The beacon normally answers in milliseconds; the timeout is only a
        // fallback when the phone has left the restaurant Wi-Fi.
        DiscoveryBeacon? beacon = await QueryUdpBroadcastAsync();
        if (beacon != null)
        {
            AddCandidate(beacon.LanUrl, "", 0, "lan");
            AddCandidate(beacon.PeerUrl, "", 1, "peer");
            AddCandidate(beacon.CloudflareUrl, "", 2, "cloudflare");
        }

        // Pick the first healthy endpoint in strict priority order. Probes run
        // concurrently, so waiting for LAN does not add the peer/Cloudflare
        // timeouts on top of each other.
        foreach (int priority in new[] { 0, 1, 2 })
        {
            var group = probes.Where(p => p.Endpoint.Priority == priority).ToList();
            if (group.Count == 0) continue;

            EndpointProbe? winner = await FirstSuccessfulProbeAsync(group);
            if (winner != null)
            {
                Android.Util.Log.Info("RMS", $"Selected {winner.Endpoint.Label} endpoint {winner.Endpoint.Url} (priority {winner.Endpoint.Priority})");
                return winner.Endpoint;
            }
        }

        return null;
    }

    private static async Task<EndpointProbe?> FirstSuccessfulProbeAsync(List<EndpointProbe> probes)
    {
        var pending = probes.Select(p => p.Task).ToList();
        while (pending.Count > 0)
        {
            Task<bool> completed = await Task.WhenAny(pending);
            pending.Remove(completed);
            if (completed.Status == TaskStatus.RanToCompletion && completed.Result)
            {
                return probes.FirstOrDefault(p => ReferenceEquals(p.Task, completed));
            }
        }
        return null;
    }

    private static int ProbeTimeoutFor(int priority) => priority switch
    {
        0 => PROBE_LAN_TIMEOUT_MS,
        1 => PROBE_PEER_TIMEOUT_MS,
        _ => PROBE_TUNNEL_TIMEOUT_MS
    };

    private async Task<DiscoveryBeacon?> QueryUdpBroadcastAsync()
    {
        try
        {
            AcquireMulticastLock();

            using var udp = new UdpClient();
            udp.EnableBroadcast = true;
            udp.Client.SendTimeout = 1000;

            byte[] pingData = Encoding.UTF8.GetBytes("RMS_DISCOVER");
            var broadcastEp = new IPEndPoint(IPAddress.Broadcast, DISCOVERY_PORT);
            await udp.SendAsync(pingData, pingData.Length, broadcastEp);

            // A second, delayed request makes the very short UDP wait much
            // more reliable on busy Wi-Fi without adding latency when the
            // first response is already waiting.
            await Task.Delay(80);
            try { await udp.SendAsync(pingData, pingData.Length, broadcastEp); } catch { }

            var receiveTask = udp.ReceiveAsync();
            Task completedTask = await Task.WhenAny(receiveTask, Task.Delay(DISCOVERY_WAIT_MS));

            if (completedTask == receiveTask)
            {
                var result = await receiveTask;
                string json = Encoding.UTF8.GetString(result.Buffer);
                using var doc = JsonDocument.Parse(json);
                var root = doc.RootElement;

                string ip = result.RemoteEndPoint.Address.ToString();
                if (string.IsNullOrEmpty(ip) || ip == "0.0.0.0" || ip == "::")
                {
                    ip = JsonString(root, "ip");
                }
                int port = JsonInt(root, "port");
                if (port == 0) port = 8080;

                if (string.IsNullOrEmpty(ip) || ip == "127.0.0.1") return null;

                string lanUrl = JsonString(root, "lan_url");
                if (string.IsNullOrEmpty(lanUrl))
                {
                    lanUrl = $"http://{ip}:{port}";
                }

                string peerUrl = JsonString(root, "peer_url");
                string cloudflareUrl = JsonString(root, "cloudflare_url");
                if (string.IsNullOrEmpty(cloudflareUrl))
                {
                    // Compatibility with beacons from older servers where
                    // tunnel_url was the only remote link.
                    cloudflareUrl = JsonString(root, "tunnel_url");
                }

                if (!string.IsNullOrEmpty(lanUrl)) SaveLanUrl(lanUrl);
                if (!string.IsNullOrEmpty(peerUrl)) SavePeerUrl(peerUrl);
                if (!string.IsNullOrEmpty(cloudflareUrl)) SaveTunnelUrl(cloudflareUrl);

                if (!string.IsNullOrEmpty(lanUrl) || !string.IsNullOrEmpty(peerUrl) || !string.IsNullOrEmpty(cloudflareUrl))
                {
                    return new DiscoveryBeacon
                    {
                        LanUrl = lanUrl,
                        PeerUrl = peerUrl,
                        CloudflareUrl = cloudflareUrl
                    };
                }
            }
            else
            {
                // The UdpClient is disposed in finally; observe the abandoned
                // receive task so its ObjectDisposedException is not unhandled.
                _ = receiveTask.ContinueWith(t => { _ = t.Exception; }, TaskScheduler.Default);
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

    private static string JsonString(JsonElement root, string name)
    {
        return root.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.String
            ? (element.GetString() ?? "")
            : "";
    }

    private static int JsonInt(JsonElement root, string name)
    {
        return root.TryGetProperty(name, out var element) && element.TryGetInt32(out int value)
            ? value
            : 0;
    }

    // TrimMode=full can remove reflection-based JsonSerializer metadata. The
    // native bridge writes only a handful of short strings, so quote them
    // directly instead of risking a fatal bridge exception on Android.
    private static string JsonQuote(string? value)
    {
        if (string.IsNullOrEmpty(value)) return "\"\"";
        var sb = new StringBuilder(value.Length + 8);
        sb.Append('"');
        foreach (char c in value)
        {
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < ' ')
                    {
                        sb.Append("\\u").Append(((int)c).ToString("x4"));
                    }
                    else
                    {
                        sb.Append(c);
                    }
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    private async Task<bool> PingServerAsync(ServerEndpoint endpoint, int timeoutMs)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(timeoutMs) };
            using var resp = await client.GetAsync(BuildApiUrl(endpoint, "/api/v1/health"));
            return resp.IsSuccessStatusCode;
        }
        catch
        {
            return false;
        }
    }

    private static string BuildApiUrl(ServerEndpoint endpoint, string path)
    {
        var builder = new UriBuilder(endpoint.Url);
        builder.Path = builder.Path.TrimEnd('/') + path;
        string query = builder.Query.TrimStart('?');
        if (!string.IsNullOrEmpty(endpoint.PeerToken))
        {
            string tokenParam = "token=" + Uri.EscapeDataString(endpoint.PeerToken);
            query = string.IsNullOrEmpty(query) ? tokenParam : query + "&" + tokenParam;
        }
        builder.Query = query;
        builder.Fragment = "";
        return builder.Uri.ToString();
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

    private static ServerEndpoint? ParseEndpoint(string? raw, int? priority, string label, string fallbackPeerToken = "")
    {
        raw = (raw ?? "").Trim();
        if (raw.Length == 0) return null;
        if (!raw.Contains("://", StringComparison.Ordinal))
        {
            raw = "http://" + raw;
        }
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri))
        {
            return null;
        }
        if (uri.Scheme != "http" && uri.Scheme != "https")
        {
            return null;
        }

        string token = "";
        string query = uri.Query.TrimStart('?');
        if (query.Length > 0)
        {
            foreach (string pair in query.Split('&', StringSplitOptions.RemoveEmptyEntries))
            {
                string[] parts = pair.Split('=', 2);
                if (parts.Length == 2 &&
                    string.Equals(Uri.UnescapeDataString(parts[0]), "token", StringComparison.OrdinalIgnoreCase))
                {
                    token = Uri.UnescapeDataString(parts[1]);
                    break;
                }
            }
        }
        if (string.IsNullOrEmpty(token)) token = fallbackPeerToken;

        var builder = new UriBuilder(uri);
        if (string.Equals(builder.Scheme, "http", StringComparison.OrdinalIgnoreCase) && builder.Port == 80)
        {
            builder.Port = 8080;
        }
        builder.Query = "";
        builder.Fragment = "";
        string baseUrl = builder.Uri.GetLeftPart(UriPartial.Path).TrimEnd('/');

        int resolvedPriority = priority ?? (token.Length > 0 || builder.Port == 8083
            ? 1
            : (builder.Scheme == "https" ? 2 : 0));

        return new ServerEndpoint
        {
            Url = baseUrl,
            PeerToken = token,
            Priority = resolvedPriority,
            Label = label
        };
    }

    private static int CachedPriority(string url, string peerToken)
    {
        if (!string.IsNullOrEmpty(peerToken)) return 1;
        if (Uri.TryCreate(url, UriKind.Absolute, out var uri))
        {
            if (uri.Port == 8083) return 1;
            if (uri.Scheme == "https") return 2;
        }
        return 0;
    }

    private string GetDisplayedSavedUrl()
    {
        string saved = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
        string peerFull = _sharedPreferences?.GetString(KEY_PEER_URL, "") ?? "";
        if (!string.IsNullOrEmpty(saved) && !string.IsNullOrEmpty(peerFull))
        {
            ServerEndpoint? peer = ParseEndpoint(peerFull, null, "peer-cache");
            if (peer != null && string.Equals(peer.Url, saved, StringComparison.OrdinalIgnoreCase))
            {
                return peerFull;
            }
        }
        return saved;
    }

    // Normalise both LAN and tunnel addresses. A bare host gets http:// and the
    // RMS default port; URLs with an explicit https port/tunnel are left alone.
    // The query string is dropped because API calls append /api/v1/... to this
    // base (a legacy ?token=... would otherwise corrupt every request URL).
    private static string NormalizeServerUrl(string raw)
    {
        raw = (raw ?? "").Trim();
        if (raw.Length == 0) return raw;
        if (!raw.Contains("://", StringComparison.Ordinal))
        {
            raw = "http://" + raw;
        }
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var uri))
        {
            return raw.TrimEnd('/');
        }

        var builder = new UriBuilder(uri);
        if (string.Equals(builder.Scheme, "http", StringComparison.OrdinalIgnoreCase) && builder.Port == 80)
        {
            builder.Port = 8080;
        }
        builder.Query = "";
        builder.Fragment = "";
        return builder.Uri.GetLeftPart(UriPartial.Path).TrimEnd('/');
    }

    // An OTA bundle downloaded by a previous APK can shadow the boot.js fixes
    // shipped in Assets. Drop it once whenever the APK version code changes.
    private void InvalidateStaleOta()
    {
        try
        {
            long versionCode = 0;
            var info = PackageManager?.GetPackageInfo(PackageName ?? "", 0);
            if (info != null)
            {
                versionCode = Build.VERSION.SdkInt >= BuildVersionCodes.P
                    ? info.LongVersionCode
                    : info.VersionCode;
            }
            string stored = _sharedPreferences?.GetString(KEY_OTA_APK_VERSION, "") ?? "";
            if (stored == versionCode.ToString()) return;

            var editor = _sharedPreferences?.Edit();
            if (editor != null)
            {
                editor.PutString(KEY_OTA_APK_VERSION, versionCode.ToString());
                editor.Remove(KEY_UI_VERSION);
                editor.Apply();
            }

            foreach (var name in new[] { "ui_updates", "ui_staging" })
            {
                string dir = Path.Combine(FilesDir?.AbsolutePath ?? "", name);
                if (Directory.Exists(dir)) Directory.Delete(dir, true);
            }
        }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"OTA cache invalidation warning: {ex.Message}");
        }
    }

    public void ShowServerSetup()
    {
        _navigationGeneration++;
        _lastLoadedUrl = "";
        RunOnUiThread(() =>
        {
            try { _webView?.StopLoading(); } catch { }
            if (_setupLayout != null) _setupLayout.Visibility = ViewStates.Visible;
            if (_webView != null) _webView.Visibility = ViewStates.Gone;
            if (_serverSetupBtn != null) _serverSetupBtn.Visibility = ViewStates.Gone;
            if (_progressBar != null) _progressBar.Visibility = ViewStates.Gone;
            if (_errorText != null)
            {
                _errorText.Visibility = ViewStates.Visible;
                _errorText.Text = "Enter the LAN address, the full uj-peer link with ?token=..., or the live Cloudflare URL.";
            }

            string saved = GetDisplayedSavedUrl();
            if (!string.IsNullOrEmpty(saved) && _urlInput != null)
            {
                _urlInput.Text = saved;
                _urlInput.RequestFocus();
            }
        });
    }

    public void LaunchAppWithServer(string serverUrl)
    {
        ServerEndpoint? endpoint = ParseEndpoint(serverUrl, null, "manual");
        if (endpoint != null)
        {
            LaunchAppWithServer(endpoint);
        }
    }

    private void LaunchAppWithServer(ServerEndpoint endpoint)
    {
        SaveServerUrl(endpoint.Url);
        SaveActiveMode(endpoint.Priority == 0 ? "LAN" : endpoint.Priority == 1 ? "PEER" : "TUNNEL");
        if (endpoint.Priority == 0)
        {
            SaveLanUrl(endpoint.Url);
        }
        if (endpoint.IsPeer)
        {
            SavePeerUrl(endpoint.FullUrl);
            SavePeerToken(endpoint.PeerToken);
        }
        else
        {
            SavePeerToken("");
            if (endpoint.Priority == 2)
            {
                SaveTunnelUrl(endpoint.Url);
            }
        }
        _navigationGeneration++;
        _isAuthenticated = false;

        RunOnUiThread(() =>
        {
            _setupLayout!.Visibility = ViewStates.Gone;
            _webView!.Visibility = ViewStates.Visible;
            if (_serverSetupBtn != null) _serverSetupBtn.Visibility = ViewStates.Gone;
            _progressBar!.Visibility = ViewStates.Visible;

            string loadUrl;
            if (endpoint.IsPeer)
            {
                // The uj-peer proxy authenticates the first HTML request with
                // ?token=... and then sets an HttpOnly session cookie. Loading
                // the peer URL as the top-level page gives API, WebSocket and
                // media requests that same-origin cookie, so the full app works
                // without putting the tunnel token on every fetch.
                loadUrl = endpoint.FullUrl;
            }
            else
            {
                string encodedServer = System.Net.WebUtility.UrlEncode(endpoint.Url);
                // Load embedded UI instantly from local appassets origin.
                // boot.js rewrites every relative /api call to the server URL.
                loadUrl = $"http://{ASSET_HOST}/index.html?server={encodedServer}&v={DateTimeOffset.UtcNow.ToUnixTimeSeconds()}";
            }
            _lastLoadedUrl = loadUrl;
            _webView.LoadUrl(loadUrl);
        });

        // The peer page is served by the live server, so it is already current.
        // For embedded UI builds check for OTA updates quietly in background.
        if (!endpoint.IsPeer)
        {
            Task.Run(() => CheckForOTAUpdates(endpoint.Url));
        }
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
                    if (header.Key.StartsWith("Content-", StringComparison.OrdinalIgnoreCase))
                    {
                        if (httpRequest.Content == null && method != HttpMethod.Get && method != HttpMethod.Head)
                        {
                            // WebView does not expose request bodies to
                            // ShouldInterceptRequest. Keep the content object so
                            // content headers remain valid; boot.js routes real
                            // writes directly to the server.
                            httpRequest.Content = new ByteArrayContent(Array.Empty<byte>());
                        }
                        httpRequest.Content?.Headers.TryAddWithoutValidation(header.Key, header.Value);
                        continue;
                    }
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
                { "Access-Control-Allow-Headers", "*" },
                { "Access-Control-Allow-Private-Network", "true" },
                { "Cache-Control", "no-store" }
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

            // Never let an older Main Station UI replace this APK's server-setup
            // controls. The check is additive: a newer bundle that keeps these
            // features still installs normally.
            string settingsModule = Path.Combine(stagingDir, "js", "screens", "settings.js");
            if (!File.Exists(settingsModule))
            {
                Android.Util.Log.Warn("RMS", "OTA bundle rejected: settings.js missing");
                Directory.Delete(stagingDir, true);
                return;
            }
            string settingsText = File.ReadAllText(settingsModule);
            if (!settingsText.Contains("diag-smart-input-peer", StringComparison.Ordinal) ||
                !settingsText.Contains("getNativeConnectionInfo", StringComparison.Ordinal) ||
                !settingsText.Contains("applyNativeConnectionConfig", StringComparison.Ordinal) ||
                !settingsText.Contains("refreshNativeLinks", StringComparison.Ordinal))
            {
                Android.Util.Log.Warn("RMS", "OTA bundle rejected: it predates native route controls");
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
                string encoded = JsonQuote(serverUrl);
                string js = $"window.__RMS_SERVER_URL__ = {encoded}; try {{ localStorage.setItem('rms_server_url', {encoded}); }} catch(e) {{}}";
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
            UpdateServerSetupVisibility();
            SyncNativeAuthState();
        });
    }

    public void ShowError(string message)
    {
        RunOnUiThread(() =>
        {
            _progressBar!.Visibility = ViewStates.Gone;
            _webView!.Visibility = ViewStates.Gone;
            _setupLayout!.Visibility = ViewStates.Visible;
            if (_serverSetupBtn != null) _serverSetupBtn.Visibility = ViewStates.Gone;
            _errorText!.Text = message;
            _errorText.Visibility = ViewStates.Visible;

            string saved = GetDisplayedSavedUrl();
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

    public string GetSavedServerUrl()
    {
        return _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
    }

    private void SaveTunnelUrl(string url)
    {
        _sharedPreferences?.Edit()?.PutString(KEY_TUNNEL_URL, url)?.Apply();
    }

    private void SaveLanUrl(string url)
    {
        _sharedPreferences?.Edit()?.PutString(KEY_LAN_URL, url)?.Apply();
    }

    private void SavePeerUrl(string url)
    {
        _sharedPreferences?.Edit()?.PutString(KEY_PEER_URL, url)?.Apply();
    }

    private void SavePeerToken(string token)
    {
        _sharedPreferences?.Edit()?.PutString(KEY_PEER_TOKEN, token)?.Apply();
    }

    private void SaveActiveMode(string mode)
    {
        _sharedPreferences?.Edit()?.PutString(KEY_ACTIVE_MODE, mode)?.Apply();
    }

    private string ResolveActiveMode()
    {
        string mode = _sharedPreferences?.GetString(KEY_ACTIVE_MODE, "") ?? "";
        if (!string.IsNullOrEmpty(mode)) return mode;

        string saved = _sharedPreferences?.GetString(KEY_SAVED_URL, "") ?? "";
        if (string.IsNullOrEmpty(saved)) return "OFFLINE";
        if (!string.IsNullOrEmpty(_sharedPreferences?.GetString(KEY_PEER_TOKEN, "") ?? "")) return "PEER";
        if (Uri.TryCreate(saved, UriKind.Absolute, out var uri))
        {
            if (uri.Port == 8083) return "PEER";
            if (string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return "TUNNEL";
        }
        return "LAN";
    }

    public string GetNativeConnectionInfoJson()
    {
        string lan = _sharedPreferences?.GetString(KEY_LAN_URL, "") ?? "";
        string peer = _sharedPreferences?.GetString(KEY_PEER_URL, "") ?? "";
        string cloudflare = _sharedPreferences?.GetString(KEY_TUNNEL_URL, "") ?? "";
        // Quote each string directly so full trimming never needs reflection
        // over an anonymous DTO.
        return "{" +
               "\"active_url\":" + JsonQuote(GetDisplayedSavedUrl()) + "," +
               "\"mode\":" + JsonQuote(ResolveActiveMode()) + "," +
               "\"lan_url\":" + JsonQuote(lan) + "," +
               "\"peer_url\":" + JsonQuote(peer) + "," +
               "\"cloudflare_url\":" + JsonQuote(cloudflare) + "," +
               "\"client_name\":" + JsonQuote("Android Smart POS") +
               "}";
    }

    public string ApplyNativeConnectionConfig(string lanRaw, string peerRaw, string cloudflareRaw)
    {
        if (Interlocked.CompareExchange(ref _nativeConfigBusy, 1, 0) != 0)
        {
            return ConfigErrorJson("Another connection update is still running.");
        }

        string Fail(string message)
        {
            Interlocked.Exchange(ref _nativeConfigBusy, 0);
            return ConfigErrorJson(message);
        }

        try
        {
            ServerEndpoint? lan = null;
            ServerEndpoint? peer = null;
            ServerEndpoint? cloudflare = null;

            if (!string.IsNullOrWhiteSpace(lanRaw))
            {
                lan = ParseEndpoint(lanRaw, 0, "lan");
                if (lan == null || lan.IsPeer ||
                    !lan.Url.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                {
                    return Fail("The LAN link must be a direct http://... station address.");
                }
            }

            if (!string.IsNullOrWhiteSpace(peerRaw))
            {
                peer = ParseEndpoint(peerRaw, 1, "peer");
                if (peer == null || !peer.IsPeer ||
                    !peer.Url.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                {
                    return Fail("The uj-peer link needs the full LAN link with ?token=...");
                }
            }

            if (!string.IsNullOrWhiteSpace(cloudflareRaw))
            {
                cloudflare = ParseEndpoint(cloudflareRaw, 2, "cloudflare");
                if (cloudflare == null || cloudflare.IsPeer)
                {
                    return Fail("Enter the Cloudflare tunnel URL without a uj-peer token.");
                }
            }

            if (lan == null && peer == null && cloudflare == null)
            {
                return Fail("Enter at least one LAN, uj-peer, or Cloudflare link.");
            }

            // Save the three choices immediately so the fields survive a page
            // reload and the next app launch. The active route is only changed
            // after a health check (and Cloudflare approval, if needed).
            var editor = _sharedPreferences?.Edit();
            if (editor != null)
            {
                editor.PutString(KEY_LAN_URL, lan?.Url ?? "");
                editor.PutString(KEY_PEER_URL, peer?.FullUrl ?? "");
                editor.PutString(KEY_PEER_TOKEN, peer?.PeerToken ?? "");
                editor.PutString(KEY_TUNNEL_URL, cloudflare?.Url ?? "");
                editor.Apply();
            }

            Interlocked.Increment(ref _linksRefreshGeneration);
            int navigationGeneration = ++_navigationGeneration;
            Task.Run(() => ProbeNativeConfigAndConnectAsync(lan, peer, cloudflare, navigationGeneration));

            return "{\"ok\":true,\"message\":" +
                   JsonQuote("Checking LAN, then uj-peer, then Cloudflare...") + "}";
        }
        catch (Exception ex)
        {
            Android.Util.Log.Error("RMS", $"Native connection config failed: {ex}");
            return Fail("Could not apply the connection settings.");
        }
    }

    private static string ConfigErrorJson(string message)
    {
        return "{\"ok\":false,\"error\":" + JsonQuote(message) + "}";
    }

    private async Task ProbeNativeConfigAndConnectAsync(
        ServerEndpoint? lan,
        ServerEndpoint? peer,
        ServerEndpoint? cloudflare,
        int navigationGeneration)
    {
        try
        {
            var probes = new List<EndpointProbe>();
            void Add(ServerEndpoint? endpoint)
            {
                if (endpoint == null) return;
                probes.Add(new EndpointProbe
                {
                    Endpoint = endpoint,
                    Task = PingServerAsync(endpoint, ProbeTimeoutFor(endpoint.Priority))
                });
            }

            Add(lan);
            Add(peer);
            Add(cloudflare);

            foreach (int priority in new[] { 0, 1, 2 })
            {
                var group = probes.Where(p => p.Endpoint.Priority == priority).ToList();
                if (group.Count == 0) continue;

                EndpointProbe? winner = await FirstSuccessfulProbeAsync(group);
                if (winner == null) continue;
                if (navigationGeneration != _navigationGeneration) return;

                if (winner.Endpoint.Priority == 2)
                {
                    bool approved = await AskCloudflareConsentAsync();
                    if (!approved)
                    {
                        if (navigationGeneration != _navigationGeneration) return;
                        SendNativeConfigResult(false,
                            "Cloudflare was not approved. The active connection was not changed.", "");
                        return;
                    }
                    if (navigationGeneration != _navigationGeneration) return;
                }

                LaunchAppWithServer(winner.Endpoint);
                SendNativeConfigResult(true,
                    winner.Endpoint.Priority == 0 ? "Connected through the LAN station." :
                    winner.Endpoint.Priority == 1 ? "Connected through uj-peer." :
                    "Connected through Cloudflare.",
                    winner.Endpoint.Url);
                return;
            }

            if (navigationGeneration != _navigationGeneration) return;
            SendNativeConfigResult(false,
                "None of the entered links answered. Check that the station is running and the full peer token is present.",
                "");
        }
        catch (Exception ex)
        {
            Android.Util.Log.Error("RMS", $"Native connection probe failed: {ex}");
            SendNativeConfigResult(false, "Connection test failed. Check the links and try again.", "");
        }
        finally
        {
            Interlocked.Exchange(ref _nativeConfigBusy, 0);
        }
    }

    private Task<bool> AskCloudflareConsentAsync()
    {
        var completion = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        RunOnUiThread(() =>
        {
            try
            {
                if (IsFinishing)
                {
                    completion.TrySetResult(false);
                    return;
                }

                new AlertDialog.Builder(this)
                    .SetTitle("Use Cloudflare tunnel?")
                    .SetMessage("LAN and uj-peer did not answer. Cloudflare works over the internet and may be slower. Use it for this session?")
                    .SetCancelable(false)
                    .SetPositiveButton("Use Cloudflare", (s, e) => completion.TrySetResult(true))
                    .SetNegativeButton("Not now", (s, e) => completion.TrySetResult(false))
                    .Show();
            }
            catch (Exception ex)
            {
                Android.Util.Log.Warn("RMS", $"Cloudflare consent dialog failed: {ex.Message}");
                completion.TrySetResult(false);
            }
        });
        return completion.Task;
    }

    private void SendNativeConfigResult(bool ok, string message, string url)
    {
        string json = "{\"ok\":" + (ok ? "true" : "false") +
                      ",\"message\":" + JsonQuote(message) +
                      ",\"url\":" + JsonQuote(url) + "}";
        RunOnUiThread(() =>
        {
            try
            {
                _webView?.EvaluateJavascript(
                    "window.__rmsNativeConfigResult && window.__rmsNativeConfigResult(" + json + ");",
                    null);
            }
            catch { }
        });
    }

    public void RefreshNativeLinks()
    {
        try
        {
            int generation = Interlocked.Increment(ref _linksRefreshGeneration);
            Task.Run(async () =>
            {
                try
                {
                    // Discovery updates the saved LAN/peer/Cloudflare links but
                    // must not switch a healthy active session.
                    await DiscoverServerAsync(forceIgnoreSaved: true);
                }
                catch (Exception ex)
                {
                    Android.Util.Log.Warn("RMS", $"Link refresh warning: {ex.Message}");
                }

                if (generation != _linksRefreshGeneration) return;
                RunOnUiThread(() =>
                {
                    try
                    {
                        _webView?.EvaluateJavascript(
                            "window.__rmsNativeLinksUpdated && window.__rmsNativeLinksUpdated();",
                            null);
                    }
                    catch { }
                });
            });
        }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"Link refresh could not start: {ex.Message}");
        }
    }

    public void TestNativeConnections(string lanRaw, string peerRaw, string cloudflareRaw)
    {
        int generation = Interlocked.Increment(ref _nativeTestGeneration);
        Task.Run(async () =>
        {
            try
            {
                Task<string> lanTask = TestEndpointJson(lanRaw, 0, "lan-test");
                Task<string> peerTask = TestEndpointJson(peerRaw, 1, "peer-test");
                Task<string> tunnelTask = TestEndpointJson(cloudflareRaw, 2, "cloudflare-test");
                await Task.WhenAll(lanTask, peerTask, tunnelTask);
                if (generation != _nativeTestGeneration) return;

                string json = "{\"lan\":" + await lanTask +
                              ",\"peer\":" + await peerTask +
                              ",\"tunnel\":" + await tunnelTask +
                              ",\"cloudflare_requires_confirmation\":true}";

                RunOnUiThread(() =>
                {
                    try
                    {
                        _webView?.EvaluateJavascript(
                            "window.__rmsNativeTestResult && window.__rmsNativeTestResult(" + json + ");",
                            null);
                    }
                    catch { }
                });
            }
            catch (Exception ex)
            {
                Android.Util.Log.Warn("RMS", $"Native connection test failed: {ex.Message}");
                RunOnUiThread(() =>
                {
                    try
                    {
                        _webView?.EvaluateJavascript(
                            "window.__rmsNativeTestResult && window.__rmsNativeTestResult(" +
                            "{\"error\":" + JsonQuote("Connection test failed.") + "});",
                            null);
                    }
                    catch { }
                });
            }
        });
    }

    private async Task<string> TestEndpointJson(string raw, int priority, string label)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return "{\"configured\":false,\"ok\":false,\"url\":\"\",\"latency_ms\":0,\"error\":" +
                   JsonQuote("Not configured") + "}";
        }

        ServerEndpoint? endpoint = ParseEndpoint(raw, priority, label);
        string validationError = "";
        if (endpoint == null)
        {
            validationError = "Invalid link";
        }
        else if (priority == 0 && (endpoint.IsPeer ||
                 !endpoint.Url.StartsWith("http://", StringComparison.OrdinalIgnoreCase)))
        {
            validationError = "Use a direct http://... LAN link";
        }
        else if (priority == 1 && !endpoint.IsPeer)
        {
            validationError = "uj-peer needs the full ?token=... link";
        }
        else if (priority == 2 && endpoint.IsPeer)
        {
            validationError = "Cloudflare link must not contain a peer token";
        }

        if (endpoint == null || validationError.Length > 0)
        {
            return "{\"configured\":true,\"ok\":false,\"url\":" +
                   JsonQuote(endpoint?.Url ?? "") + ",\"latency_ms\":0,\"error\":" +
                   JsonQuote(validationError) + "}";
        }

        var stopwatch = Stopwatch.StartNew();
        bool ok = await PingServerAsync(endpoint, ProbeTimeoutFor(priority));
        stopwatch.Stop();

        return "{\"configured\":true,\"ok\":" + (ok ? "true" : "false") +
               ",\"url\":" + JsonQuote(endpoint.Url) +
               ",\"latency_ms\":" + stopwatch.ElapsedMilliseconds +
               ",\"error\":" + JsonQuote(ok ? "" : "Unreachable") + "}";
    }

    public void HandleWebViewRendererGone()
    {
        if (_rendererRecoveryInProgress) return;
        _rendererRecoveryInProgress = true;

        RunOnUiThread(() =>
        {
            try
            {
                string lastUrl = _lastLoadedUrl;
                bool recoveredRecently =
                    (DateTime.UtcNow - _lastRendererRecoveryUtc).TotalSeconds < 10;
                _lastRendererRecoveryUtc = DateTime.UtcNow;

                var oldWebView = _webView;
                var parent = oldWebView?.Parent as ViewGroup;
                int index = parent != null && oldWebView != null
                    ? parent.IndexOfChild(oldWebView)
                    : -1;

                parent?.RemoveView(oldWebView);
                oldWebView?.Destroy();

                var freshWebView = new WebView(this)
                {
                    LayoutParameters = new RelativeLayout.LayoutParams(
                        ViewGroup.LayoutParams.MatchParent,
                        ViewGroup.LayoutParams.MatchParent),
                    Visibility = ViewStates.Visible
                };
                if (parent != null)
                {
                    parent.AddView(freshWebView, index >= 0 ? index : 0);
                }

                _webView = freshWebView;
                SetupWebView();
                if (_setupLayout != null) _setupLayout.Visibility = ViewStates.Gone;
                if (_progressBar != null) _progressBar.Visibility = ViewStates.Gone;

                if (!string.IsNullOrEmpty(lastUrl) && !recoveredRecently)
                {
                    _webView.LoadUrl(lastUrl);
                }
                else
                {
                    ShowServerSetup();
                    if (_errorText != null)
                    {
                        _errorText.Visibility = ViewStates.Visible;
                        _errorText.Text = "The app view restarted. Tap Auto-Detect or Connect to continue.";
                    }
                }
            }
            catch (Exception ex)
            {
                Android.Util.Log.Error("RMS", $"WebView renderer recovery failed: {ex}");
                ShowServerSetup();
                if (_errorText != null)
                {
                    _errorText.Visibility = ViewStates.Visible;
                    _errorText.Text = "The app view restarted. Tap Auto-Detect or Connect to continue.";
                }
            }
            finally
            {
                _rendererRecoveryInProgress = false;
            }
        });
    }

    public void Rediscover()
    {
        RunOnUiThread(() => StartAutoDiscovery(force: true));
    }

    public void SetAuthenticated(bool authenticated)
    {
        if (_isAuthenticated == authenticated) return;
        _isAuthenticated = authenticated;
        RunOnUiThread(UpdateServerSetupVisibility);
    }

    private void UpdateServerSetupVisibility()
    {
        if (_serverSetupBtn == null) return;
        bool show = !_isAuthenticated &&
                    _webView != null && _webView.Visibility == ViewStates.Visible &&
                    _setupLayout != null && _setupLayout.Visibility != ViewStates.Visible;
        _serverSetupBtn.Visibility = show ? ViewStates.Visible : ViewStates.Gone;
    }

    private void SyncNativeAuthState()
    {
        if (_webView == null || _webView.Visibility != ViewStates.Visible) return;
        const string js = @"(function(){
            if (window.__rmsNativeAuthTimer) return;
            function sync(){
                try {
                    var t = localStorage.getItem('rms_auth_token') || localStorage.getItem('token')
                         || sessionStorage.getItem('rms_auth_token') || sessionStorage.getItem('token');
                    if (window.RMSNativeBridge && window.RMSNativeBridge.setAuthenticated) {
                        window.RMSNativeBridge.setAuthenticated(t ? '1' : '0');
                    }
                } catch(e) {}
            }
            sync();
            window.__rmsNativeAuthTimer = setInterval(sync, 1500);
        })();";
        _webView.EvaluateJavascript(js, null);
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

// Small JS bridge so the login screen can offer a native "Change Server"
// action without hardcoding any network address in the web bundle.
[Android.Runtime.Preserve(AllMembers = true)]
public class RMSNativeBridge : Java.Lang.Object
{
    private readonly MainActivity _activity;

    public RMSNativeBridge(MainActivity activity)
    {
        _activity = activity;
    }

    [JavascriptInterface]
    [Export("getServerUrl")]
    public string GetServerUrl()
    {
        try { return _activity.GetSavedServerUrl(); }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"getServerUrl bridge failed: {ex.Message}");
            return "";
        }
    }

    [JavascriptInterface]
    [Export("openServerSetup")]
    public void OpenServerSetup()
    {
        try { _activity.ShowServerSetup(); }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"openServerSetup bridge failed: {ex.Message}");
        }
    }

    [JavascriptInterface]
    [Export("getNativeConnectionInfo")]
    public string GetNativeConnectionInfo()
    {
        try { return _activity.GetNativeConnectionInfoJson(); }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"getNativeConnectionInfo bridge failed: {ex.Message}");
            return "{}";
        }
    }

    [JavascriptInterface]
    [Export("applyNativeConnectionConfig")]
    public string ApplyNativeConnectionConfig(string lanRaw, string peerRaw, string cloudflareRaw)
    {
        try { return _activity.ApplyNativeConnectionConfig(lanRaw, peerRaw, cloudflareRaw); }
        catch (Exception ex)
        {
            Android.Util.Log.Error("RMS", $"applyNativeConnectionConfig bridge failed: {ex}");
            return "{\"ok\":false,\"error\":\"Could not apply the connection settings.\"}";
        }
    }

    [JavascriptInterface]
    [Export("refreshNativeLinks")]
    public void RefreshNativeLinks()
    {
        try { _activity.RefreshNativeLinks(); }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"refreshNativeLinks bridge failed: {ex.Message}");
        }
    }

    [JavascriptInterface]
    [Export("testNativeConnections")]
    public void TestNativeConnections(string lanRaw, string peerRaw, string cloudflareRaw)
    {
        try { _activity.TestNativeConnections(lanRaw, peerRaw, cloudflareRaw); }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"testNativeConnections bridge failed: {ex.Message}");
        }
    }

    [JavascriptInterface]
    [Export("rediscover")]
    public void Rediscover()
    {
        try { _activity.Rediscover(); }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"rediscover bridge failed: {ex.Message}");
        }
    }

    [JavascriptInterface]
    [Export("setAuthenticated")]
    public void SetAuthenticated(string state)
    {
        try { _activity.SetAuthenticated(state == "1"); }
        catch (Exception ex)
        {
            Android.Util.Log.Warn("RMS", $"setAuthenticated bridge failed: {ex.Message}");
        }
    }

    [JavascriptInterface]
    [Export("isNative")]
    public bool IsNative() => true;

    [JavascriptInterface]
    [Export("openWhatsApp")]
    public string OpenWhatsApp(string phoneDigits, bool isVideo)
    {
        try { return _activity.OpenWhatsAppCall(phoneDigits, isVideo); }
        catch (Exception ex)
        {
            Android.Util.Log.Error("RMS", $"openWhatsApp bridge failed: {ex.Message}");
            return "error";
        }
    }
}

public class RMSWebChromeClient : WebChromeClient
{
    private readonly MainActivity _activity;

    public RMSWebChromeClient(MainActivity activity)
    {
        _activity = activity;
    }

    public override bool OnShowFileChooser(WebView? webView, IValueCallback? filePathCallback, FileChooserParams? fileChooserParams)
    {
        if (_activity.HandleShowFileChooser(filePathCallback, fileChooserParams))
        {
            return true;
        }
        return base.OnShowFileChooser(webView, filePathCallback, fileChooserParams);
    }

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

    public override bool ShouldOverrideUrlLoading(WebView? view, IWebResourceRequest? request)
    {
        var rawUrl = request?.Url?.ToString();
        if (!string.IsNullOrEmpty(rawUrl) && _activity.TryHandleExternalNavigation(rawUrl))
        {
            return true;
        }
        return base.ShouldOverrideUrlLoading(view, request);
    }

    public override bool OnRenderProcessGone(WebView? view, RenderProcessGoneDetail? detail)
    {
        // A crashed renderer is not recoverable for the old WebView. Returning
        // true tells Android the app handled it; without this, the OS can kill
        // the whole POS while the user is opening Diagnostics.
        Android.Util.Log.Error("RMS", "WebView renderer process gone; recreating the app view");
        try { _activity.HandleWebViewRendererGone(); }
        catch (Exception ex)
        {
            Android.Util.Log.Error("RMS", $"Renderer recovery dispatch failed: {ex.Message}");
        }
        return true;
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