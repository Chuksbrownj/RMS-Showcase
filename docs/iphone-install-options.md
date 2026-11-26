# iPhone / iOS Installation Options for RMS

> **Status:** Reference & Options Held for Later Implementation  
> **Scope:** Ways to run or install RMS on staff/admin iPhones with or without the public Apple App Store.

---

## Summary Comparison

| Method | App Store Required? | Mac Required to Build? | Apple Developer Fee | Expiry / Re-sign Needed? | Install UX on iPhone |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Safari PWA ("Add to Home Screen")** | No | No (works directly from Windows RMS + HTTPS) | \$0 | Never expires | Open URL in Safari → Share → Add to Home Screen |
| **2. Signed `.mobileconfig` WebClip Profile** | No | No (can be served/signed directly from Go backend) | \$0 (or existing domain SSL cert) | Never expires | Tap Download link → Settings → VPN & Device Management → Install |
| **3. Free `.ipa` Sideload (AltStore / Sideloadly / Xcode)** | No | Mac (or Windows AltServer/Sideloadly) + Mac/CI to compile | \$0 | **Expires every 7 days** (max 3 apps) | USB/Wi-Fi sideload + weekly refresh |
| **4. Ad Hoc `.ipa` OTA (`itms-services://`, BuzzCast-style)** | No (private/direct) | Yes (macOS + Xcode or GitHub Actions `macos-latest`) | \$99/year | Annual cert renewal; **100 iPhones/year UDID cap** | Tap link on website (`https://ujkitchenbar.app/ios`) → Install → Trust Profile |
| **5. Private TestFlight Build** | No public listing | Yes (macOS / Xcode / CI) | \$99/year | Build expires every **90 days** (easy 1-tap update) | Open TestFlight invite link → Install (up to 10,000 testers, no UDIDs) |
| **6. Apple Enterprise `.ipa` OTA (`itms-services://`, BuzzCast Enterprise)** | No | Yes (macOS / Xcode / CI) | \$299/year | Annual cert; strict Apple org eligibility (D-U-N-S, internal staff only) | Tap link on website → Install → Settings → VPN & Device Management → Trust |

---

## Option Details

### A. Best Immediate Direct-Install Flow (Zero Fee, No Expiry): PWA / `.mobileconfig` WebClip
- **How it works:** RMS's frontend (`frontend/`) runs full-screen in iOS standalone mode and talks to your running Windows RMS server over HTTPS/WSS (e.g., via your `ujkitchenbar.app` Cloudflare Tunnel or LAN).
- **`.mobileconfig` WebClip ("Download for iPhone" experience):**
  - The RMS Go backend serves `/ios-install.mobileconfig` from an install page such as `https://ujkitchenbar.app/ios`.
  - Staff tap **Download → Allow**, then go to **Settings → General → VPN & Device Management → Install Profile**, putting a full-screen **UJ Kitchen & Bar / RMS** icon directly on the iPhone Home Screen.
- **Verified codebase fixes needed when implementing Option A:**
  1. **Fix `apple-touch-icon` in `frontend/index.html`:** Currently `<link rel="apple-touch-icon" href="/img/rms-logo.svg">` uses `.svg`, which iOS Safari ignores; replace with a `180x180` PNG (`icon-180.png`) served explicitly in `internal/server/router.go`.
  2. **Fix iOS viewport height in `frontend/css/layout.css`:** Replace remaining `height: 100vh` rules with `100dvh` fallbacks so the iOS keyboard/bottom bar never clips content.
  3. **Extend touch/phone styling beyond `apk-build`:** Expose phone/portrait layout adjustments from `frontend/css/base.css` and `frontend/css/tokens.css` cleanly for iOS standalone PWAs as well as Android WebView (`apk-build`).
  4. **Ensure HTTPS for Service Worker:** iOS Safari requires HTTPS (such as Cloudflare Tunnel on `ujkitchenbar.app`) to activate `frontend/sw.js` and `wss://` WebSockets.
  5. **Printing caveat:** iPhones cannot access local USB thermal printers directly; mobile prints must route through the RMS Windows server/network print queue.

### B. Exact BuzzCast-Style Native `.ipa` OTA Route (`itms-services://`)
- **How BuzzCast distributes outside the App Store:**
  - Website serves an HTTPS `itms-services://?action=download-manifest&url=https://.../manifest.plist` link pointing to a signed `.ipa`.
  - User taps install → iOS prompts to install → User opens **Settings → General → VPN & Device Management** → taps **Trust** on the developer certificate.
- **Requirements for RMS to use this route:**
  - Scaffold an iOS `WKWebView` wrapper (mirroring `RMSWrapper/RMSWrapper.csproj` for Android) compiled via macOS/Xcode or a GitHub Actions `macos-latest` workflow.
  - Sign with either:
    - **Apple Developer (\$99/year) Ad Hoc OTA:** Up to 100 registered iPhone UDIDs/year with zero App Store review, using the exact same `itms-services://` website install flow. *(Or use **Private TestFlight** for up to 10,000 devices without UDID collection.)*
    - **Apple Developer Enterprise (\$299/year):** Unlimited internal employee distribution without UDIDs, subject to Apple enterprise approval and internal-use-only enforcement (public/shared certs risk remote revocation by Apple).

