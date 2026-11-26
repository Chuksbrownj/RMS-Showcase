# Customer Social Dining App (`RMS Social` / Consumer App) — Product Strategy & Architecture Plan

> **Status:** Future Build Strategy & Architecture Spec (No implementation code written yet)  
> **Strategic Verdict:** **8/10** as a product concept if positioned as **social dining commerce** rather than another food delivery clone; **requires disciplined phased execution** so engineering sync, wallet compliance, and moderation stay rock-solid.

---

## 1. Reframed Product Positioning

**Avoid positioning this as "just another food delivery app."** Third-party food delivery is crowded and margin-thin. The real differentiation lies at the intersection of **social relationships, peer-funded consumption, dining experiences, payments, and live restaurant infrastructure**.

### Positioning Statement: **"Social dining, powered by people."**

A social commerce platform built around food where people discover meals and venues, **treat friends**, **organize group outings and dates**, **reserve tables**, and **pay together seamlessly** — wired directly into live restaurant POS, Kitchen Display (KDS), and Table Management infrastructure.

| Core Pillar | What Users Do | Why It Wins |
| :--- | :--- | :--- |
| **Treat Someone** | Send or pay **"Sponsor My Meal"** requests via `@username` or external share links | Turns everyday cravings into viral social gifting & paid user acquisition |
| **Eat Together** | Create **Eat-Out Groups**, invite contacts, pick meals, split bills, accept partial sponsors | Digitizes messy group WhatsApp hangout planning before anyone leaves home |
| **Book Experiences** | Reserve tables, booths, date nights, and curated menus timed to arrival | Feeds straight into RMS live floor plans & pre-prep kitchen workflows |
| **Pay Seamlessly** | Top up dining wallet, settle split bills, pay sponsor links, or scan QR at counter | Eliminates failed counter transfers, fake screenshots, and awkward cash chasing |

---

## 2. Central Feature #1: "Sponsor My Meal" (`Beg for Food` Viral Loop)

Instead of hiding peer food requests as a minor setting, treat **"Sponsor My Meal"** as a flagship acquisition & engagement engine:

### User Flow
1. A customer browses the live venue menu (or uses the AI concierge) and builds a meal basket (e.g., *₦8,500*).
2. They tap **"Sponsor My Meal"** (`"Ask a Friend / Request Treat"`), optionally add a short note, and either:
   - Tag an in-app contact via `@username`, **or**
   - Generate a universal **"Pay For My Meal" share link** to paste on **WhatsApp, X (Twitter), or Instagram**.
3. **Zero-Install Web Checkout for the Sponsor:** Someone who does not even have the app yet taps the link, sees the clean meal card and amount, and pays instantly via card/bank transfer (powered by a licensed PSP).
4. **Instant Conversion Flywheel:**
   - The restaurant receives the paid order automatically.
   - The recipient receives their food.
   - The external sponsor sees *"Download app / Create your `@tag`"* after paying (social gifting + P2P food payment + referral marketing + direct restaurant revenue in one flow).

### Privacy & Anti-Spam Guardrails (Mandatory)
- **Hidden Delivery Address:** When Person B pays for Person A's food request, Person B **never sees Person A's street address, gate instructions, or raw phone number** (shown only as *"Delivering to `@amina`'s saved address"*). Only the restaurant dispatch/rider accesses delivery coordinates.
- **Anti-Harassment Controls:** Restrict incoming requests by default to **Contacts / Mutual Friends**, cap requests per hour to non-contacts, and provide one-tap **Block / Mute Requests**.
- **App Store Review Framing:** Use playful, compliant labels (`"Sponsor My Meal"`, `"Treat a Friend"`, `"Meal Request"`) alongside Nigerian cultural humor without tripping Apple/Google automated anti-panhandling flags.

---

## 3. Prepaid Dining Wallet & Financial Model

### Why Prepaid Wallets Matter — And Critical Realities
- **Illustrative Float Math:** If **10,000 customers** each hold an average dining balance of **₦5,000**, total prepaid customer balances equal **₦50,000,000** (*₦50 million*), driving repeat store visits and instant counter QR checkouts.
- **Accounting & Legal Reality (Challenge Assumption):**
  - Customer wallet balances are **liabilities owed to customers and partner venues — NOT company revenue or freely spendable operating cash**.
  - You cannot assume a "closed-loop" label automatically bypasses Central Bank of Nigeria (CBN) or local financial licensing — especially once **wallet gift transfers between users**, refunds, or multi-restaurant settlements exist.
- **Recommended Financial Architecture:**
  1. **Partner With a Licensed PSP First:** Power wallet top-ups, virtual bank accounts, card payments, and merchant custody/payouts through a licensed provider (e.g., Paystack, Flutterwave, or Monnify; Stripe/Apple Pay internationally) rather than holding raw customer deposits unassisted, and get formal legal review before enabling peer-to-peer wallet transfers.
  2. **Immutable Double-Entry Ledger:** Maintain an append-only `wallet_ledger` (`credit`, `debit`, `hold`, `refund`, `idempotency_key`) reconciled daily against PSP settlement reports.
  3. **iOS & Android Billing Compliance:** Physical meals, drinks, dining reservations, and real-world dining wallet top-ups qualify as physical commerce (exempt from Apple's 30% IAP cut), **provided** the in-app AI dining concierge remains free rather than gated behind digital-only subscription/token purchases on iOS.

---

## 4. Social Dining, Eat-Out Groups & Partial Sponsorships

Digitizing pre-hangout coordination solves why group dining falls apart in chat apps:

1. Host creates an **Eat-Out Group** (*"Friday Night Hangout"*), invites phone contacts / `@username` friends.
2. Members vote on venue/time (in multi-venue phase) and add their own dishes to a **Shared Group Table Session**.
3. Bill splits transparently via **Equal Split**, **Pay Your Own Items**, or **Mixed Contribution + Partial Sponsors** — e.g.:

| Participant | Role | Contribution |
| :--- | :--- | :--- |
| Person A (`@chidi`) | Organizer / Meal + Drinks | ₦15,000 |
| Person B (`@tolu`) | Meal | ₦8,000 |
| Person C (`@amara`) | Starter + Drink | ₦5,000 |
| Sponsor (`@boss_d`) | *"Drinks on me"* contribution | ₦10,000 |
| **Total Confirmed Group Order** | **Locked + Table Booked** | **₦38,000** |

4. Once funded, the table reservation locks automatically on RMS Tables and pre-selected dishes fire to Kitchen/Bar KDS timed for arrival.

---

## 5. Transactional AI Agent (From Chatbot to Workflow Execution)

Instead of a passive menu Q&A bot, upgrade the existing RMS AI architecture (`internal/ai/`) into an **executable dining concierge** hooked into live restaurant inventory, pricing, and table APIs:

> **Example Prompt:** *"Plan a birthday dinner for six people this Saturday. Budget is ₦100,000."*
- **Agent Executes End-to-End:**
  1. Queries live venue table capacity & Saturday availability (`#tables`).
  2. Builds balanced shared-platter + drink menu options strictly from in-stock items totaling `<= ₦100,000`.
  3. Calculates suggested per-person split (`~₦16,700` each) or optional host/sponsor portions.
  4. Creates the shareable **Group Invite & Split Payment Link**.
  5. Collects contributions via wallet/card.
  6. Confirms the table reservation and schedules prep confirmations directly inside RMS.

---

## 6. Critical Challenges & What to Fix Before Building

### A. Launch Scope Discipline (Avoid Building 8 Products in v1)
Combining delivery, table bookings, social networking, wallets, AI workflow agents, GPS people discovery, group splits, and loyalty on Day 1 invites complexity and delayed launch.
- **Lean Launch Core (Ship First — 3 Transaction Primitives):**
  1. **Discover** food & live menu / availability.
  2. **Sponsor a Meal or Order Food** (`@tag` + external shareable pay link).
  3. **Book a Table & Pay** (prepaid wallet / card / transfer).
- Layer **Eat-Out Group Splits & Transactional AI** cleanly in Wave 2, and defer **Nearby People Discovery** to Wave 3 once trust & moderation systems exist.

### B. Hardest Engineering Problem: Cloud-to-Local RMS Sync
The local RMS Go/SQLite store terminal runs inside the venue for sub-5ms speed and ISP-outage survival, whereas a mobile customer app needs 99.9%+ cloud availability (`PostgreSQL + Redis + APNs/FCM`).
- **Required Engineering Guarantees Before Launch:**
  - **Inventory Consistency & Soft Holds:** Real-time stock deltas (`CommitInventory` / out-of-stock pushes from RMS) + temporary cart stock holds so customers cannot pay for sold-out kitchen dishes.
  - **Strict Idempotency Keys:** Every wallet debit, sponsor payment, and order push carries a UUID `idempotency_key` to eliminate duplicate orders or double charges on mobile retries.
  - **Atomic Table Reservation Locks:** Server-validated time-slot reservations preventing walk-in hostess tables from colliding with app bookings.
  - **Offline Outage Handling:** If venue internet drops mid-service, cloud shows *"Venue temporarily offline / accepting scheduled bookings"* cleanly rather than accepting unfulfilled instant orders; queued reconciliations replay cleanly via `internal/sync/` on reconnect.
  - **Wallet & POS Counter Reconciliation:** QR scan-to-pay tokens validate server-side via short-lived HMAC/OTP dynamic QR codes so counter checkouts post cleanly into RMS `transactions` and Z-Reports.

### C. Privacy & Trust on "See Someone Close to You" (Deferred to Wave 3)
- Never broadcast live raw street GPS on a public map (high stalking risk & App Store rejection risk).
- Build as **Strict Opt-In Check-In / Mutual Contacts Only**: shows *"Tunde checked in at Lounge VIP — Open to share a table"* or coarse radius (*"2 km away"*), requires 18+ verification, **Ghost Mode**, and one-tap **Block / Report**.

### D. Follow System & Open Chat With Strict "2-Message Stranger Gate"
Users should have a dedicated social space to follow other diners and chat cleanly without turning into a spam/harassment inbox:
- **Asymmetric Follow Model (`Follow` / `Following` / `Mutuals`):** Any user can browse `@username` dining profiles and choose whether to follow someone or not.
- **Inbox vs. Message Requests Split:**
  - **Primary Inbox (Unlimited Chat):** Active once two users follow each other mutually, share an Eat-Out Group, or once the recipient accepts/replies to a conversation.
  - **Message Requests Folder (Strangers / Non-Mutuals):** Unsolicited DMs from strangers land cleanly in a separate *Requests* tab without noisy push alerts spam.
- **Server-Enforced 2-Message Stranger Cap (`stranger_msg_count <= 2`):**
  - A stranger (anyone the recipient does **not** follow back or has not yet replied to) can send a **maximum of 2 messages total** while awaiting reply (`remaining = 2 -> 1 -> 0`).
  - Once `stranger_msg_count == 2` and `recipient_replied == false`, the backend locks further sends on that thread (`403/429 awaiting_recipient_reply`) and the UI disables the composer showing *"Waiting for `@tag` to reply or follow back."*
  - Immediately when the recipient replies or follows back, the gate lifts automatically into normal two-way chat; tapping **Decline** or **Block** permanently prevents future messages from that sender.
  - Unsolicited *"Sponsor My Meal"* requests sent to non-contacts also count against/respect this gate so spammers cannot flood strangers with meal requests.

### E. Opt-In "Plan a Date With a Stranger" (Safe Public-Venue Dining — Wave 3)
Because the restaurant already serves as a trusted, staffed physical venue, social discovery can safely support planning a first dinner/coffee date with someone new — **only under strict safety and App Store moderation controls (deferred until Wave 3)**:
- **Strict Opt-In "Open to Dining Invites" Toggle (Off by Default):** Users who turn off discovery never receive stranger date proposals; 18+ age verification is mandatory.
- **Public Restaurant Venue Only (Zero Home Addresses / Raw GPS):** Date invites always lock to a **verified restaurant table/time slot** (`UJ` or partner RMS venue) — never off-premise residential addresses, private phone numbers, or live street coordinates.
- **Tied Directly Into the 2-Message Stranger Cap:** Sending a structured **Date Invite Card** (*Venue, Time Slot, Dining Style, Split vs. Host-Pays Option*) counts toward the **2-message stranger cap** (`no spamming multiple date cards`).
- **Prepaid Anti-Flake Table Deposit (`wallet_ledger` Hold):** Optionally requires the inviter (or both parties when splitting) to place a refundable dining wallet hold/commitment applied straight toward the meal bill — reducing no-shows for both guests and the restaurant.
- **One-Tap Safety Controls:** Recipient taps **Accept Table Date**, **Counter-Propose Time/Split**, or **Decline / Block**; venue staff only release table seating under `@usernames` until guests arrive.

---

## 7. Strategic Question: Single Venue First vs. Multi-Restaurant RMS Network

| Dimension | Single Restaurant Validation (`Phase 1–2`) | Multi-Restaurant RMS Network (`Phase 3+`) |
| :--- | :--- | :--- |
| **Operational Complexity** | Low — one kitchen, one menu, one floor plan | High — multi-merchant onboarding, payouts & disputes |
| **Financial Reconciliation** | Single merchant settlement ledger | Multi-merchant split settlements & payouts |
| **User Validation Speed** | Fast launch on live existing customer base | Slower chicken-and-egg supply acquisition |
| **Long-Term Upside** | Strong venue loyalty & direct margin capture | Compelling marketplace network effects (`RMS` as infrastructure + Consumer App as social layer) |

**Recommended Strategy:** **Validate deeply on one flagship venue first (e.g., UJ), prove "Sponsor My Meal" virality + Prepaid Wallet + Table Booking + Group Dining conversions**, and build the Cloud Sync Adapter generically around existing RMS APIs so any restaurant already running RMS can opt into the shared consumer network seamlessly in Wave 3.

---

## 8. Mobile Stack & Screen Architecture (`Android + iOS`)

- **Recommended Client Tech:** **React Native (Expo)** (or Flutter) targeting native iOS (`App Store` / `APNs`) and Android (`Google Play` / `FCM`), plus a **lightweight responsive Web Checkout page** strictly for instant external *"Sponsor My Meal"* link payments without forcing app downloads first.
- **Core Mobile Navigation (5 Primary Tabs + Social Chat & AI Concierge):**
  1. **`Discover`** — Menu showcase, chef specials, quick *"Order"*, *"Sponsor This"*, & *"Book Table / AI Date"* CTAs.
  2. **`Treat / Sponsor`** — Incoming food requests, sent cravings, and 1-tap shareable WhatsApp/X/IG *"Sponsor My Meal"* card generator.
  3. **`Groups & Dates`** — Eat-Out Groups, contact invites, split-bill & sponsor contribution tracker, and live floor-linked table bookings.
  4. **`Social Chat & Follow`** — Follow/unfollow `@username` profiles, Inbox vs. Message Requests, and server-enforced **2-message stranger cap** locked until the recipient replies or follows back.
  5. **`Wallet & `@tag`** — Closed-loop / PSP balance (`ledger`), top-up, Scan/Show Counter QR to pay in-store, `@username` privacy controls, and future opt-in **Venue Check-In / Nearby**.
  - *(Plus dedicated **AI Concierge** workflow screen accessible straight from Discover CTAs for end-to-end date, menu & group split planning.)*

