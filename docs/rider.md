# RMS Rider App (`RMS Rider`) — Architecture & Integration Plan

**Status:** Planning Complete (No implementation changes made yet)  
**Target Stack:** Shared RMS Go/Fiber Backend + SQLite + WebSocket Hub + Modular Frontend (`#/rider`) + Dedicated Android Host (`RMS-Rider.apk`)

---

## 1. Executive Summary & Current Baseline

Right now, delivery dispatch in RMS handles order staging, charges, bank-transfer verification, and WhatsApp notifications inside the main app, while assigning a rider (`SendRiderDetails` in `internal/ai/staged_delivery.go`) only writes plain text (`Rider: Name (Phone)`) into `orders.server_notes` and sends a WhatsApp message to the customer.

Your existing architecture already provides most of the foundation needed to add an industry-standard Rider App without running a separate backend:
- **Android Native Host (`RMSWrapper/`)**: `RMSWrapper/RMSWrapper.csproj` compiles a `.NET 10` Android wrapper (`MainActivity.cs`) hosting the `frontend/` assets locally with LAN, `uj-peer`, and Cloudflare discovery, and `RMSWrapper/AndroidManifest.xml` already declares intents for `tel:` dialing and `whatsapp://` (`com.whatsapp` / `com.whatsapp.w4b`).
- **Real-Time Hub (`internal/websocket/events.go`)**: Already broadcasts scoped real-time events (`EventOrderCreated`, `EventOrderStatusChanged`, `EventSystemNotification`) across `ClientCFD`, `ClientKDS`, `ClientDashboard`, `ClientTablet`, and `ClientTunnelProxy`.
- **External Connectivity (`internal/cloudflared/supervisor.go` & `internal/tunnel/tunnel.go`)**: Already exposes the local store server externally for off-LAN access.
- **Identity & Privacy Safeguards (`internal/ai/lid_phone.go`)**: Already sanitizes WhatsApp `@lid` tokens and resolves real customer phone numbers (`ResolveConversationDisplayPhone`, `SanitizeDeliveryText`) so riders never see fake WhatsApp internal IDs.

The goal of this plan is to introduce a first-class **`RIDER` role**, a structured **delivery dispatch state machine**, a **dedicated mobile-first `#/rider` UI**, **lock-screen push notifications**, **reliable 4G connectivity + offline action queueing**, **Proof of Delivery (POD)**, and a **standalone `RMS-Rider.apk`** build that integrates seamlessly with AI Hub, POS Pending Bills, and KDS.

---

## 2. Core System Architecture

### 2.1 Dedicated `RIDER` Role & Security Isolation
- **Backend Role (`internal/models/`)**: Add `RoleRider Role = "RIDER"` alongside existing roles (`RoleAdmin`, `RoleManager`, `RoleWaiter`, `RoleChefBartender`, `RoleRestaurantStaff`, `RoleBarGrillStaff`, `RoleKitchenStaff`, `RoleAIAssistant`).
- **Strict Permission Scoping (`RolePermissions` & `internal/server/router.go`)**:
  - Riders can **only** query deliveries assigned to their `staff_id` (or open broadcast jobs when pool self-claim is enabled), toggle their own duty status, update delivery milestones, submit POD, and post GPS pings during active trips.
  - Riders have **zero access** to POS order creation, Z-reports, cash/transfer audit logs, refunds, inventory cost prices, staff payroll/lateness records, or private WhatsApp customer chat transcripts.
- **Staff Management Integration**: Restaurant admins create/disable rider profiles under Staff Management with **Name**, **Active Phone Number**, **Vehicle Type / Plate** (optional), and **Login PIN / Password**.
- **Auto-Routing (`frontend/js/router.js` & `frontend/js/auth.js`)**: `defaultScreenForRole('RIDER')` automatically routes authenticated riders to `#/rider` and locks navigation away from POS/Admin/AI screens.

### 2.2 Delivery Dispatch State Machine & Database Schema
Replace string-parsing `orders.server_notes` as the primary dispatch source of truth with dedicated SQLite tables (preserving backward compatibility by also syncing `Rider: Name (Phone)` into `orders.server_notes`):

1. **`delivery_assignments` table**:
   - `assignment_id` (PK)
   - `order_id` (indexed FK referencing `orders.order_id`)
   - `rider_id` (nullable while `UNASSIGNED`)
   - `rider_name`, `rider_phone` (snapshot at assignment time)
   - `dispatch_mode` (`DIRECT` | `BROADCAST`)
   - `status`:
     - `UNASSIGNED` -> order ready/awaiting rider
     - `OFFERED` / `ASSIGNED` -> assigned to a rider or offered to pool
     - `ACCEPTED` -> rider confirmed they are taking the trip (atomic lock prevents double-claim)
     - `DECLINED` -> rider rejected with optional reason (triggers immediate dispatcher alert)
     - `PICKED_UP` -> rider collected packaged food from counter/kitchen
     - `ON_THE_WAY` -> rider departed restaurant
     - `ARRIVED` -> rider reached customer location
     - `DELIVERED` -> completed with POD; transitions order to `models.OrderStatusFulfilled`
     - `FAILED` / `CANCELLED` -> failed attempt (customer unreachable/wrong address) or cancelled
   - Timestamps: `created_at`, `assigned_at`, `accepted_at`, `picked_up_at`, `arrived_at`, `delivered_at`, `updated_at`
   - Verification / POD fields: `delivery_otp_hash` (or code), `otp_verified`, `pod_photo_url`, `pod_recipient_name`, `failure_reason`
   - Settlement fields: `delivery_fee`, `cod_expected_amount`, `cod_collected_amount`, `settled_at`

2. **`rider_presence` table** (online/location state):
   - `rider_id` (PK), `is_online`, `duty_status` (`OFFLINE` | `AVAILABLE` | `BUSY`), `last_lat`, `last_lng`, `last_ping_at`, `active_order_id`, `updated_at`

3. **`rider_device_tokens` table** (push notification registration):
   - `token_id` (PK), `rider_id`, `device_id`, `platform` (`ANDROID_FCM` | `ANDROID_WS` | `WEB_PUSH`), `token`, `app_version`, `updated_at`, `last_seen_at`

4. **`delivery_events` audit table** (immutable timeline):
   - `event_id`, `assignment_id`, `order_id`, `actor_id`, `actor_role`, `event_type`, `metadata_json`, `created_at`

### 2.3 Backend API Endpoints (`/api/v1/rider/*` + Dispatch Extensions)
- **Dispatcher / POS / AI Hub Endpoints** (Staff roles):
  - `GET /api/v1/dispatch/riders` — list all riders with live `duty_status`, active trip count, and last seen time.
  - `POST /api/v1/dispatch/assign` — assign a specific rider (or `mode: "BROADCAST"` to available online riders) to any `DELIVERY` order (works from both AI Hub `SendRiderDetails` and POS Pending Bills).
  - `POST /api/v1/dispatch/:assignmentID/reassign` — take over or switch rider mid-flight with audit log + instant cancellation alert to the previous rider.
  - `GET /api/v1/dispatch/board` — live board for cashiers/managers showing all active delivery orders (`Kitchen Ready`, `Assigned`, `On the Way`, `Delivered`).
- **Rider App Endpoints** (`RoleRider`, plus Admin/Manager override for testing):
  - `GET /api/v1/rider/profile` — profile, duty status, today's completed trips, fees, and pending COD reconciliation.
  - `POST /api/v1/rider/status` — toggle `AVAILABLE` / `OFFLINE`.
  - `GET /api/v1/rider/jobs` — list `OFFERED` / `ASSIGNED` / `ACCEPTED` / `PICKED_UP` / `ON_THE_WAY` / `ARRIVED` jobs (plus open `BROADCAST` pool if enabled).
  - `GET /api/v1/rider/history` — completed deliveries and settlement summary for current shift/date.
  - `POST /api/v1/rider/jobs/:assignmentID/accept` — atomic DB transaction claiming the job (returns `409 Conflict` if another rider already claimed a broadcast job).
  - `POST /api/v1/rider/jobs/:assignmentID/decline` — reject with reason; notifies dispatcher immediately.
  - `POST /api/v1/rider/jobs/:assignmentID/milestone` — advance to `PICKED_UP` | `ON_THE_WAY` | `ARRIVED` (with client event timestamp + idempotency key for offline queue replay).
  - `POST /api/v1/rider/jobs/:assignmentID/complete` — submit POD (OTP and/or photo proof + recipient name), mark assignment `DELIVERED`, and mark `orders.status = FULFILLED` (same downstream sync as `MarkStagedOrderDelivered` in `internal/ai/staged_delivery.go`).
  - `POST /api/v1/rider/jobs/:assignmentID/fail` — log failed delivery attempt (alerts dispatcher instead of silently closing the order).
  - `POST /api/v1/rider/location` — lightweight GPS update (`lat`, `lng`, `accuracy`, `speed`) accepted only while on duty / active trip.
  - `POST /api/v1/rider/device-token` — register/refresh FCM or Web Push token on app launch/login.

### 2.4 Dedicated Rider UI (`#/rider`)
Mobile-first single-hand ergonomic screen usable in both Dark & Light modes, inside either Chrome PWA or the dedicated Android APK:
- **Header Bar**: Connection status dot (`Connected` / `Reconnecting` / `Offline Queue (N)`), **Online / Offline Duty Switch**, audio alert toggle, and server URL/QR quick-reconnect indicator.
- **Urgent Job Offer Banner / Modal**: Full-width alert card when a new job arrives, with countdown timer (for auto-reassignment / pool offers), pickup summary, delivery area/landmark, delivery fee, and large **Accept** / **Decline** buttons.
- **Active Delivery Workspace**:
  - **Pickup Info**: Order `#ID`, Workspace (`Restaurant` / `Bar & Grill`), KDS readiness (`Preparing` vs `Ready for Pickup`), exact item checklist (e.g., `2x Jollof Rice`, `1x Takeaway Pack`) so the rider verifies every bag before riding out.
  - **Customer & Drop-Off Card**: Customer Name, sanitized real phone (`+234...` / `080...`, never `@lid`), full street address + highlighted **Nearest Landmark / Delivery Note**.
  - **Payment Badge**: High-contrast green `PAID — NO CASH TO COLLECT` vs amber `COLLECT ON DELIVERY: ₦X,XXX` (if COD orders are ever allowed).
  - **1-Tap Utility Row**:
    - `Call Customer` (`tel:...`)
    - `WhatsApp Customer` (`whatsapp://send?phone=...`)
    - `Open Google Maps` (`https://www.google.com/maps/search/?api=1&query=...` or `geo:0,0?q=...`)
  - **Progression Stepper**: Swipe / tap confirmation with accidental-tap protection: `Confirm Pickup` -> `Start Trip (On the Way)` -> `Arrived at Gate` -> `Complete Delivery (POD)`.
- **Trips & Settlement Tab**: Today's trip list, timestamps, delivery fees earned, and total COD collected (if any).

---

## 3. Industry-Standard Notification Architecture

A delivery rider's screen is usually locked inside a pocket or mounted with Google Maps in the foreground. Relying only on an open WebView JavaScript timer will miss orders when Android Doze mode suspends background tabs. Therefore, RMS Rider needs a **dual-layer notification system**:

### Layer A — In-App Real-Time Layer (WebSocket)
- Add `ClientRider ClientType = "RIDER"` and events in `internal/websocket/events.go`:
  - `DELIVERY_ASSIGNED` / `DELIVERY_OFFERED` (targeted strictly to the assigned `rider_id`, or all `AVAILABLE` `ClientRider` sockets for `BROADCAST`)
  - `DELIVERY_REASSIGNED` / `DELIVERY_CANCELLED` (dismisses alert immediately if job is withdrawn)
  - `ORDER_READY_FOR_PICKUP` (notifies the rider when KDS bumps/completes preparation!)
  - `DISPATCH_ALERT` (notifies AI Hub / POS cashiers when a rider declines, marks arrived, fails, or completes delivery)
- Triggers instant UI update, vibration pattern, and looping/distinct dispatch chime while `#/rider` is active.

### Layer B — True Background / Lock-Screen Push Notifications
1. **Primary (Industry Gold Standard): Firebase Cloud Messaging (FCM)**
   - Go backend sends a high-priority FCM v1 message (`priority: "high"`, `android.notification.channel_id: "rms_dispatch_urgent"`) whenever a job is assigned, offered, cancelled, or marked ready in Kitchen.
   - `RMS-Rider` Android wrapper includes a native `FirebaseMessagingService`:
     - Wakes the phone reliably even when the screen is off or the app was swiped away.
     - Displays a high-importance heads-up lock-screen notification with custom sound/vibration and action buttons (`Open Job`).
     - Tapping opens `#/rider?order=<id>` directly.
2. **No-Google / Private-APK Fallback: Native Android Foreground Service**
   - For devices without Google Play Services (or offline-LAN-only setups without Firebase credentials), `MainActivity` / a native Android `ForegroundService` (`START_STICKY`) maintains a lightweight native `ClientWebSocket` heartbeat when the rider toggles **"Go Online"** and posts native `NotificationManager` alerts using a high-priority channel (`POST_NOTIFICATIONS` + `WAKE_LOCK` + `FOREGROUND_SERVICE_DATA_SYNC`).
   - Displays a quiet persistent notification (`"RMS Rider — Online & Listening for Orders"`) that guarantees Android will not kill the listener in the background.
3. **Browser PWA Fallback (Web Push / VAPID in `frontend/sw.js`)**:
   - Allows testing or backup use from mobile Chrome without installing the APK (subject to standard mobile browser background limits compared to native FCM).

---

## 4. Integration With Existing RMS Modules

1. **AI Hub (`frontend/js/screens/ai_assistant.js` & `internal/ai/staged_delivery.go`)**:
   - Upgrade `openRiderDetailsModal` from plain text inputs into a **Rider Selector** showing online/offline status and current active load (`"Musa (0803... — Available)"`), while keeping manual override (`Custom / Third-Party Dispatch`) for external bolt/errand riders.
   - Selecting an in-house rider assigns the job in `delivery_assignments`, triggers push/WS alert to the rider's phone, and still sends the customer the WhatsApp confirmation (`SendRiderDetails`).
   - When the rider taps **On the Way** or **Delivered** in the Rider App:
     - Customer automatically gets concise WhatsApp milestone updates (optional toggle in Settings, using `sendViaBridge` and keeping `MarkStagedOrderDelivered` single-source rules intact).
     - The AI Hub delivery card (`renderDeliveryConfirmedView` / collapsed bar) updates in real time without manual clicks.
2. **POS Pending Bills (`frontend/js/screens/pos.js`)**:
   - Walk-in phone orders marked `DELIVERY` at the POS counter also create a `delivery_assignments` row so riders receive POS delivery jobs alongside WhatsApp AI orders in one unified queue.
3. **KDS Kitchen / Bar Synchronization**:
   - When kitchen/bar marks tickets ready (`SUBTICKET_UPDATED` / `ORDER_STATUS_CHANGED`), the assigned rider receives an `"Order #RK3B5T is Ready for Pickup"` ping automatically — reducing kitchen-counter bottlenecks.
4. **WhatsApp AI Context Awareness**:
   - Inject live `delivery_assignments` state (`Preparing in Kitchen`, `Assigned to Musa`, `Picked up 6 mins ago — On the way`) into `buildLiveAIContextWithScreenshot` so when a customer messages *"Where is my order?"*, the AI gives an exact, real-time answer.

---

## 5. Field Connectivity, Offline Resilience & Packaging

### 5.1 Reliable 4G/5G Connectivity Outside Store Wi-Fi
- **Problem**: Currently `internal/cloudflared/supervisor.go` spawns ephemeral `trycloudflare.com` quick tunnels whose URL changes whenever the restaurant PC restarts. A rider 5 km away on cellular data cannot reconnect to a rotated URL.
- **Recommended Solution**:
  - Support a **Named Cloudflare Tunnel** token in RMS Settings (fixed custom domain like `https://dispatch.yourrestaurant.com` routing safely to `localhost:8080` over encrypted HTTPS/WSS with zero router port forwarding).
  - *Alternative if no custom domain yet*: Add a lightweight server-URL beacon/sync endpoint (or manual dynamic QR re-pair), though a cheap domain + free Cloudflare Named Tunnel is the standard production setup.
- **1-Scan QR Pairing**: Generate a QR code inside **Settings -> Rider App** containing the server's public URL (and optional workspace slug). A rider scans once with the Rider App setup screen to link permanently.

### 5.2 Offline Action Queue
- Motorbike riders routinely lose signal in basements, estates, and elevators.
- Persist pending status transitions (`PICKED_UP`, `ARRIVED`, `DELIVERED` + `client_timestamp` + unique `idempotency_key` + queued POD photo) in IndexedDB inside `frontend/`.
- A background sync loop retries automatically with exponential backoff as soon as connectivity returns, preserving accurate `delivered_at` timestamps without duplicating actions.

### 5.3 Separate Android APK Build (`RMS-Rider.apk`)
- Parameterize `RMSWrapper/RMSWrapper.csproj` and `scripts/build_android.ps1` (or add a clean companion wrapper project/MSBuild `-p:AppVariant=Rider`):
  - **Distinct Package Name**: `com.ujkitchen.rmsrider` (can be installed side-by-side with the staff `RMSWrapper` POS APK on the same phone).
  - **Distinct Branding**: App name `"RMS Rider"`, dedicated rider icon, splash badge, default initial route `#/rider`, HTTPS public-URL-first connection strategy (unlike POS which prefers local Wi-Fi LAN first).
  - **Permissions in Manifest**: `INTERNET`, `ACCESS_NETWORK_STATE`, `POST_NOTIFICATIONS` (Android 13+), `ACCESS_FINE_LOCATION` / `ACCESS_COARSE_LOCATION` (foreground/active-trip only), `CAMERA` (for POD photo + server QR scan), `WAKE_LOCK`, and `FOREGROUND_SERVICE` (if using the WS foreground service option).

---

## 6. Phased Rollout Roadmap

- **Phase 1 — Core Rider Dispatch MVP**
  - Add `RoleRider`, `delivery_assignments` + `rider_presence` tables, `/api/v1/rider/*` & `/api/v1/dispatch/*` endpoints, `#/rider` mobile UI, AI Hub + POS dispatcher picker, WebSocket `ClientRider` live alerts, Google Maps + Call + WhatsApp deep links, and `RMS-Rider.apk` build target.
- **Phase 2 — Lock-Screen Push, Proof of Delivery & Offline Sync**
  - Add Firebase FCM (`rider_device_tokens` + `FirebaseMessagingService`) and/or Native Foreground Service fallback, optional 4-digit WhatsApp Delivery OTP & Camera Photo POD, and IndexedDB Offline Action Queue.
- **Phase 3 — Production Field Operations & Analytics**
  - Add Named Cloudflare Tunnel UI in Settings, 1-scan Rider QR Onboarding, active-trip GPS pings + Dispatcher Live Status Board, AI Hub *"Where is my order?"* live status context, and Rider Earnings & Settlement / Z-Report breakdown.

---

## 7. Design Questions & Recommended Industry-Standard Answers

Below are the key product decisions needed before coding starts, paired with recommended defaults tailored to RMS and real-world food delivery:

### Q1. Dispatch Model: Direct assignment by staff vs. Broadcast pool ("first to accept wins")?
- **Recommended Answer: Support Both (Default = Direct Assignment, Optional = Broadcast Pool).**
  - Staff already choose/confirm delivery fees and talk to customers in AI Hub, so **Direct Assignment** from an online-rider dropdown gives the cashier full control and accountability.
  - Adding a **"Broadcast to All Available Riders"** button lets rush-hour orders go to whoever taps **Accept** first (guarded by an atomic database transaction so two riders can never claim the same order).

### Q2. Background Notifications: Firebase FCM vs. Native Android Foreground Service?
- **Recommended Answer: FCM Primary + Optional Foreground Service Toggle.**
  - **FCM** is the battery-friendly industry standard for waking locked Android phones instantly via Google Play Services even if the app was force-swiped.
  - Adding an optional **"Always-On Duty Listener" (Android Foreground Service)** switch lets riders on budget phones without reliable Google Play background delivery still receive 100% reliable audio/notification alerts while on shift.

### Q3. Proof of Delivery (POD): One-tap Delivered, Photo Proof, or Customer Delivery OTP?
- **Recommended Answer: Configurable per Setting (Default = Photo OR 4-Digit OTP, with Manager Bypass).**
  - Automatically emailing/WhatsApping a **4-digit Delivery OTP** when payment is confirmed or rider departs prevents *"I didn't receive my food"* disputes with zero hardware cost.
  - **Photo Proof** handles gate/security drop-offs where the customer asks the rider to leave food with a gateman/receptionist.
  - Making strict OTP/Photo toggleable in Settings (with Admin/Manager override in RMS) ensures a customer with a dead phone never blocks the rider from closing a trip.

### Q4. Remote Access on Mobile Data (4G/5G): Quick Tunnel vs. Named Domain?
- **Recommended Answer: Named Cloudflare Tunnel (`trycloudflare.com` fallback only for local testing).**
  - Quick tunnels (`internal/cloudflared/supervisor.go`) rotate their random URL if the restaurant computer restarts or power blinks. A **Named Cloudflare Tunnel** keeps one permanent `https://...` hostname inside the Rider APK forever.

### Q5. Rider Access to Customer Phone Numbers & WhatsApp `@lid` Handling?
- **Recommended Answer: Strict Privacy Filtering & Auto-Scrubbing.**
  - Riders should see only the **first name / display name**, **delivery address + landmark**, **sanitized real phone** (`ResolveConversationDisplayPhone` / `SanitizePhoneInput`), and order items — never internal `@lid` tokens or private chat threads.
  - Once `DELIVERED` is completed (or after a short post-delivery grace window, e.g., 30 minutes), hide full customer phone numbers from the rider's history list to protect customer privacy.

### Q6. Handling Cash on Delivery (COD) vs. Prepaid Transfers?
- **Recommended Answer: Support Prepaid Flagged Clearly + Optional COD Ledger.**
  - RMS AI Hub orders are already 100% prepaid bank-transfer before dispatch (`confirm-payment` -> `transactions`). Marking jobs explicitly **`PREPAID — DO NOT COLLECT CASH`** protects against double-charging.
  - If POS walk-in/phone deliveries ever allow unpaid dispatch, track `cod_expected_amount` & `cod_collected_amount` on `delivery_assignments` so cashiers reconcile rider cash-in-hand at shift close.

### Q7. GPS Location Tracking: Always-On vs. Active-Trip Only?
- **Recommended Answer: Active-Trip / On-Duty Only (15–30s Interval).**
  - Only send GPS coordinates when the rider is `ON_THE_WAY` (or toggled `Online`) and immediately stop tracking when `OFFLINE` or `DELIVERED`. This preserves phone battery, minimizes mobile data usage, and respects rider privacy after work hours.

### Q8. Should Riders Have In-App Chat With Customers Inside the Rider APK?
- **Recommended Answer: Use 1-Tap Native Call (`tel:`) + WhatsApp (`whatsapp://`) Deep Links First.**
  - In practice, customers reply fastest on normal phone calls or standard WhatsApp when a rider is at their gate. Reusing [`AndroidManifest.xml`](file:///c:/Users/HP%20Zbook%20Studio/Desktop/RMS/RMS/RMSWrapper/AndroidManifest.xml) intents gives zero friction on day one without exposing the restaurant's business WhatsApp account to rider devices. Automated status milestones (*"Picked up"*, *"Arrived"*) still go from the restaurant's central WhatsApp line.

---

## 8. Pre-Implementation Sign-Off Checklist (When Ready to Code)

Before starting **Phase 1**, confirm these 5 choices (default recommendations pre-selected):
- [ ] **Auth & Pairing**: Standard staff PIN/Password login + 1-Scan Restaurant QR URL setup.
- [ ] **Dispatch Mode**: Both Direct Rider Selection and Broadcast Pool enabled.
- [ ] **Push Alerts**: Firebase FCM + optional Android Foreground Service fallback.
- [ ] **Proof of Delivery**: Optional 4-digit WhatsApp OTP + Camera Photo (configurable in Settings).
- [ ] **Remote URL**: Named Cloudflare Tunnel hostname (recommended) vs. Quick Tunnel sync.

