using Android.App;
using Android.OS;
using Android.Webkit;
using Android.Widget;
using Android.Views;
using Android.Content;
using Android.Security.Keystore;
using Javax.Crypto;
using Javax.Crypto.Spec;
using Java.Security;
using Java.Nio.Charset;
using System;
using System.Text;

namespace RMSWrapper;

[Activity(Label = "@string/app_name", MainLauncher = true, ResizeableActivity = true, Theme = "@android:style/Theme.NoTitleBar.Fullscreen", ConfigurationChanges = Android.Content.PM.ConfigChanges.Orientation | Android.Content.PM.ConfigChanges.ScreenSize | Android.Content.PM.ConfigChanges.SmallestScreenSize | Android.Content.PM.ConfigChanges.ScreenLayout)]
public class MainActivity : Activity
{
    private WebView? _webView;
    private LinearLayout? _setupLayout;
    private EditText? _urlInput;
    private Button? _connectBtn;
    private TextView? _errorText;
    private ProgressBar? _progressBar;
    private ISharedPreferences? _sharedPreferences;
    
    private const string PREFS_FILE = "secure_rms_prefs";
    private const string KEY_SAVED_URL_ENC = "saved_rms_url_enc";
    private const string KEY_SAVED_URL_IV = "saved_rms_url_iv";
    private const string KEYSTORE_ALIAS = "rms_wrapper_key";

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
            Window!.Attributes!.LayoutInDisplayCutoutMode = LayoutInDisplayCutoutMode.ShortEdges;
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

        string savedUrl = DecryptUrl();
        if (!string.IsNullOrEmpty(savedUrl))
        {
            _urlInput!.Text = savedUrl;
            LoadUrl(savedUrl);
        }

        _connectBtn!.Click += (s, e) =>
        {
            string url = _urlInput!.Text?.Trim() ?? "";
            if (!url.StartsWith("http://") && !url.StartsWith("https://"))
            {
                url = "http://" + url;
            }
            
            _errorText!.Visibility = ViewStates.Gone;
            LoadUrl(url, saveUrl: true);
        };
    }

    private string DecryptUrl()
    {
        try
        {
            string encBase64 = _sharedPreferences!.GetString(KEY_SAVED_URL_ENC, "") ?? "";
            string ivBase64 = _sharedPreferences.GetString(KEY_SAVED_URL_IV, "") ?? "";

            if (string.IsNullOrEmpty(encBase64) || string.IsNullOrEmpty(ivBase64)) return "";

            byte[] enc = Convert.FromBase64String(encBase64);
            byte[] iv = Convert.FromBase64String(ivBase64);

            var keyStore = KeyStore.GetInstance("AndroidKeyStore");
            keyStore.Load(null);
            var secretKey = (ISecretKey)keyStore.GetKey(KEYSTORE_ALIAS, null)!;
            
            if (secretKey == null) return "";

            var cipher = Cipher.GetInstance("AES/GCM/NoPadding");
            cipher.Init(CipherMode.DecryptMode, secretKey, new GCMParameterSpec(128, iv));
            byte[] decoded = cipher.DoFinal(enc);
            return Encoding.UTF8.GetString(decoded);
        }
        catch (Exception)
        {
            return "";
        }
    }

    private void EncryptAndSaveUrl(string url)
    {
        try
        {
            var keyStore = KeyStore.GetInstance("AndroidKeyStore");
            keyStore.Load(null);

            if (!keyStore.ContainsAlias(KEYSTORE_ALIAS))
            {
                var keyGenerator = KeyGenerator.GetInstance(KeyProperties.KeyAlgorithmAes, "AndroidKeyStore");
                var spec = new KeyGenParameterSpec.Builder(KEYSTORE_ALIAS, KeyStorePurpose.Encrypt | KeyStorePurpose.Decrypt)
                    .SetBlockModes(KeyProperties.BlockModeGcm)
                    .SetEncryptionPaddings(KeyProperties.EncryptionPaddingNone)
                    .Build();
                keyGenerator.Init(spec);
                keyGenerator.GenerateKey();
            }

            var secretKey = (ISecretKey)keyStore.GetKey(KEYSTORE_ALIAS, null)!;
            var cipher = Cipher.GetInstance("AES/GCM/NoPadding");
            cipher.Init(CipherMode.EncryptMode, secretKey);
            
            byte[] iv = cipher.GetIV();
            byte[] enc = cipher.DoFinal(Encoding.UTF8.GetBytes(url));

            _sharedPreferences!.Edit()!
                .PutString(KEY_SAVED_URL_ENC, Convert.ToBase64String(enc))!
                .PutString(KEY_SAVED_URL_IV, Convert.ToBase64String(iv))!
                .Apply();
        }
        catch (Exception)
        {
            // Ignore keystore errors, fallback to not saving if platform doesn't support it securely
        }
    }

    private void SetupWebView()
    {
        _webView!.Settings.JavaScriptEnabled = true;
        _webView.Settings.DomStorageEnabled = true;
        _webView.Settings.DatabaseEnabled = true;
        _webView.Settings.SetSupportMultipleWindows(false);
        _webView.Settings.MediaPlaybackRequiresUserGesture = false;
        _webView.Settings.UseWideViewPort = true;
        _webView.Settings.LoadWithOverviewMode = true;
        _webView.Settings.CacheMode = CacheModes.Normal;
        _webView.Settings.OffscreenPreRaster = true;

        // Hardware acceleration for low-end EPOS / Android devices
        _webView.SetLayerType(LayerType.Hardware, null);

        _webView.SetWebChromeClient(new WebChromeClient());
        _webView.SetWebViewClient(new RMSWebViewClient(this));
    }

    private void LoadUrl(string url, bool saveUrl = false)
    {
        _setupLayout!.Visibility = ViewStates.Gone;
        _webView!.Visibility = ViewStates.Visible;
        _progressBar!.Visibility = ViewStates.Visible;
        
        if (saveUrl)
        {
            EncryptAndSaveUrl(url);
        }

        // Retain local cache for blazing-fast subsequent launches on low-end APK hardware
        _webView.LoadUrl(url);
    }

    public void OnPageFinished()
    {
        _progressBar!.Visibility = ViewStates.Gone;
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
            
            string saved = DecryptUrl();
            if (!string.IsNullOrEmpty(saved))
            {
                _urlInput!.Text = saved;
            }
        });
    }

    public override void OnBackPressed()
    {
        if (_webView!.Visibility == ViewStates.Visible && _webView.CanGoBack())
        {
            _webView.GoBack();
        }
        else
        {
            new AlertDialog.Builder(this)
                .SetTitle("Exit RMS")
                .SetMessage("Are you sure you want to close the POS?")
                .SetPositiveButton("Yes", (s, e) => base.OnBackPressed())
                .SetNegativeButton("No", (s, e) => { })
                .Show();
        }
    }
}

public class RMSWebViewClient : WebViewClient
{
    private readonly MainActivity _activity;

    public RMSWebViewClient(MainActivity activity)
    {
        _activity = activity;
    }

    public override void OnPageFinished(WebView? view, string? url)
    {
        base.OnPageFinished(view, url);
        _activity.OnPageFinished();
    }

    public override void OnReceivedError(WebView? view, IWebResourceRequest? request, WebResourceError? error)
    {
        base.OnReceivedError(view, request, error);
        if (request != null && request.IsForMainFrame && error != null)
        {
            _activity.ShowError($"Connection failed: {error.Description}");
        }
    }

    public override void OnReceivedHttpError(WebView? view, IWebResourceRequest? request, WebResourceResponse? errorResponse)
    {
        base.OnReceivedHttpError(view, request, errorResponse);
        if (request != null && request.IsForMainFrame && errorResponse != null && errorResponse.StatusCode >= 400)
        {
            _activity.ShowError($"HTTP Error: {errorResponse.StatusCode}");
        }
    }
}