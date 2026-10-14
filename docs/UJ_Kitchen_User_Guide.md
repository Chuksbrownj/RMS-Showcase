# UJ Kitchen & Bar — Point of Sale (POS) & Venue Operations Manual
## Comprehensive Staff Training Guide & Standard Operating Procedures

---

## Welcome to the RMS Suite
Welcome to **UJ Kitchen & Bar Point of Sale (RMS)**! This system is an offline-first, real-time venue operations platform connecting our front-of-house registers, waiter tablets, kitchen display systems (KDS), customer-facing screens, and managerial dashboards.

Whether you are a Cashier, Waiter, Bartender, Chef, Manager, or Superadmin, this manual details every screen, tab, button, and daily operational procedure you need to master your role.

---

# Table of Contents
1. [Core Concepts & Roles](#1-core-concepts--roles)
2. [Starting Your Shift: Clock-In & Login](#2-starting-your-shift-clock-in--login)
3. [The Point of Sale (POS) Module](#3-the-point-of-sale-pos-module)
4. [Checkout & Payment Processing](#4-checkout--payment-processing)
5. [Table & Floor Plan Management](#5-table--floor-plan-management)
6. [Kitchen Display System (KDS) & Order Routing](#6-kitchen-display-system-kds--order-routing)
7. [Customer Facing Display (CFD)](#7-customer-facing-display-cfd)
8. [Transactions & Receipt Re-Printing](#8-transactions--receipt-re-printing)
9. [Cash Drawer Audits: X-Report & Z-Report](#9-cash-drawer-audits-x-report--z-report)
10. [Staff Management & Fingerprint Enrollment](#10-staff-management--fingerprint-enrollment)
11. [Inventory & Stock Control](#11-inventory--stock-control)
12. [Reports & Business Analytics](#12-reports--business-analytics)
13. [System Settings & Hardware Configuration](#13-system-settings--hardware-configuration)
14. [Remote Windows Registers & Android Tablets](#14-remote-windows-registers--android-tablets)
15. [Daily Checklists & Troubleshooting Guide](#15-daily-checklists--troubleshooting-guide)

---

## 1. Core Concepts & Roles

### 1.1 Dual-Workspace Architecture
UJ Kitchen & Bar operates two distinct workspaces within the same application:
1. **RESTAURANT:** Dedicated to the dining room, kitchen dishes, appetizers, main courses, and family dining.
2. **BAR & GRILL:** Dedicated to the bar counter, lounge, beer, wines, cocktails, and BBQ grill station.

*Tip:* You can switch workspaces using the selector dropdown in the top navigation bar. Every workspace has its own independent catalog, pricing, bank transfer account details, receipt branding, and kitchen routing.

### 1.2 Role Hierarchy & Permissions
- **SuperAdmin:** Unrestricted access across all modules, system settings, staff biometric overrides, database tools, and financial configurations.
- **Manager:** Authorized to approve voids, apply custom order discounts, adjust stock, manage shift rosters, and sign off on daily Z-Reports.
- **Cashier (Cash Handler):** Authorized to handle cash drawers, process all payment types, print X-Reports, and close shift drawers.
- **Waiter:** Fast order taking, table assignment, sending orders to kitchen/bar, and processing digital/card settlements.
- **Chef / Bartender:** Access to Kitchen Display System (KDS) screens to view, prepare, and bump orders.

---

## 2. Starting Your Shift: Clock-In & Login

### 2.1 Biometric Clock-In (ZK9500 Optical Scanner)
1. Approach the main terminal with the connected ZK9500 fingerprint scanner.
2. On the **Timeclock** screen, gently place your enrolled finger flat on the optical sensor glass until the green scanner light illuminates.
3. The system will chime and display a confirmation toast: *"Welcome, [Your Name]! Clocked in at [Time]"*.
4. You are now officially clocked in for attendance and payroll.

### 2.2 PIN Pad Login
1. Once clocked in, switch to the **Login** tab.
2. Enter your assigned **4-digit PIN** using the on-screen keypad or keyboard.
3. Click **Unlock Terminal**. The system will authenticate your role and open your designated workspace dashboard.

### 2.3 SuperAdmin Clock-In Override (Forgotten Biometrics)
If a staff member cannot clock in due to wet hands, minor injury, or hardware maintenance:
1. The SuperAdmin logs in on their management tablet or terminal.
2. Navigate to **Staff Management → Shift Scheduling / Roster**.
3. Locate the staff member under today's schedule column.
4. Click the yellow **`[⚡ Override Clock-In]`** button on their card.
5. The staff member is immediately clocked in on the server with the audit record *"Superadmin Manual Override"*, enabling them to enter their PIN on any register immediately.

---

## 3. The Point of Sale (POS) Module

The POS module (`#/pos`) is where orders are assembled, modified, and sent to production.

```
┌───────────────────────────────────────────────┬──────────────────────────────────┐
│ Category Filter Pills [Drinks][Grill][Kitchen]│ Cart Summary          [Dine-In]  │
├───────────────────────────────────────────────┤ Table 12        Order #104       │
│ Product Cards Grid                            ├──────────────────────────────────┤
│ ┌───────────────┐ ┌───────────────┐           │ 2x Grilled Catfish   ₦14,000     │
│ │ Grilled Fish  │ │ Chapman Drink │           │    *Note: Extra Pepper           │
│ │ ₦7,000        │ │ ₦2,500        │           │ 1x Chapman Drink      ₦2,500     │
│ └───────────────┘ └───────────────┘           ├──────────────────────────────────┤
│                                               │ Subtotal: ₦16,500   Tax: ₦0      │
│ [Search menu items...]                        │ TOTAL: ₦16,500                   │
│                                               │ [HOLD ORDER]      [PAY BILL]     │
└───────────────────────────────────────────────┴──────────────────────────────────┘
```

### 3.1 Navigating the Catalog
- **Category Filter Pills:** Click categories (e.g. *Beverages*, *Grill*, *Main Dishes*, *Sides*) to narrow the product list.
- **Real-Time Search:** Type any keyword (e.g. *"rice"*, *"heineken"*) in the search box to find items in milliseconds.
- **Stock Indicators:** Items displaying a red badge are out of stock; items with yellow badges are low in inventory.

### 3.2 Building an Order
1. Click or tap any product card to add it to the cart on the right.
2. **Increase/Decrease Quantities:** Click the `+` or `-` buttons beside the item in the cart.
3. **Item Kitchen Notes:** Click the pencil/note icon beside an item to enter kitchen instructions (e.g., *"No onions"*, *"Well done"*, *"Serve cold"*). These notes print directly on the kitchen sub-ticket and appear on the chef's KDS.
4. **Remove Item:** Click the trash icon or decrement the quantity to zero to remove it from the cart.

### 3.3 Setting the Order Type & Table
- **Dine-In:** Tap the **Order Type** pill at the top of the cart and select **Dine-In**. Click **Select Table** to choose the customer's table from the floor plan.
- **Takeout / Walk-In:** Tap the pill and select **Takeaway / Walk-In**. The table requirement is removed, and the order is flagged for packaging.

### 3.4 Order Parking (Hold / Resume)
If a customer needs to step away or check with friends while other customers are waiting in line:
1. Click **Hold Order** at the bottom of the cart.
2. The current cart is saved in memory under a temporary ticket number.
3. The register clears instantly for the next customer.
4. To recall the order later, click **Parked Orders**, select the held ticket, and click **Resume Order**.

### 3.5 Applying Discounts
1. Click the **Discount** button in the cart summary.
2. Choose **Percentage (%)** or **Fixed Amount (₦)**.
3. Enter the value (e.g. `10%` for staff discount or promotional partner).
4. *(If configured)* A Manager PIN verification will be required to approve the discount.

---

## 4. Checkout & Payment Processing

Clicking the green **Pay Bill** button opens the Checkout Drawer.

### 4.1 Cash Payment
1. Select the **Cash** payment tab.
2. Click the quick cash preset buttons (e.g. `₦5,000`, `₦10,000`, `₦20,000`, or **Exact Amount**), or enter the tendered amount on the numeric keypad.
3. The system calculates the exact **Change Due** in real time.
4. Click **Complete Payment**.
5. The cash drawer opens automatically via printer pulse, and the customer receipt prints immediately.

### 4.2 Card / POS Terminal Payment
1. Select the **Card** tab.
2. Process the customer's debit/credit card on your physical bank POS terminal.
3. Once the terminal approves the transaction, enter the terminal **Reference Number / RRN** in the box.
4. Click **Confirm Card Payment**.

### 4.3 Bank Transfer & Scan-to-Pay (QR Code)
RMS features built-in bank transfer reconciliation to eliminate transfer fraud:
1. Select the **Bank Transfer** tab.
2. The screen displays the workspace's active **Bank Name**, **Account Number**, and **Account Name**.
3. A large, high-resolution **Scan-to-Pay QR Code** is displayed on both the cashier screen and the Customer Facing Display (CFD).
4. Click the **Copy Account Number** button if you need to paste it into a receipt or messaging app.
5. Once your manager confirms credit alert arrival on the venue phone, click **Confirm Transfer Received**.

### 4.4 Custom Bill Splitting (Split Bill)
When a table of guests wants to pay separately:
1. In the Checkout Drawer, click **Split Bill**.
2. Select the split method:
   - **Split by Amount:** Enter individual payment amounts for each guest (e.g. Guest 1 pays ₦10,000 via Card; Guest 2 pays ₦6,500 via Cash).
   - **Split Evenly:** Choose the number of ways to split (e.g. 2, 3, 4, 5 ways), and the system divides the bill evenly.
3. Process each split share individually using their preferred payment method.
4. Individual receipts can be printed for each guest, followed by a master settled bill.

---

## 5. Table & Floor Plan Management

The Tables module (`#/tables`) provides a live visual overview of the entire venue floor.

### 5.1 Understanding Table Statuses
- 🟢 **Available (Green):** Table is clean, vacant, and ready for seating.
- 🟡 **Occupied (Amber):** Guests are seated, and an active order is in progress. The card displays seated duration and current total.
- 🔵 **Billing (Blue):** Bill has been requested or printed; awaiting final payment settlement.
- 🔴 **Reserved (Red):** Table is reserved for upcoming guests.

### 5.2 Seating Guests & Adding Orders
1. Click on any green **Available** table.
2. Click **Start Order**.
3. You will be redirected to the POS cart with that table pre-selected.
4. Add items and tap **Send to Kitchen**. The table turns amber immediately.

### 5.3 Transferring Tables
If guests move from Table 4 to Table 12:
1. Click Table 4 on the floor plan.
2. Click **Table Actions → Transfer Table**.
3. Select Table 12 from the list.
4. All active food tickets, notes, and subtotal move to Table 12 automatically.

### 5.4 Settle & Clear Table
1. Click the occupied table.
2. Click **Settle Bill**.
3. Complete checkout via Cash, Card, or Transfer.
4. The table returns to green **Available** status, and notes clear for the next seating.

---

## 6. Kitchen Display System (KDS) & Order Routing

Mounted on displays in the food kitchen and bar lounge (`#/kds`).

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  KITCHEN DISPLAY SYSTEM — RESTAURANT                            12:45 PM     │
├───────────────────────┬──────────────────────────────┬───────────────────────┤
│ TICKET #104   Table 12│ TICKET #105          Takeout │ TICKET #102   Table 8 │
│ Waiter: John   [3m] 🟢│ Waiter: Mary          [8m] 🟢│ Waiter: David [22m] 🔴│
├───────────────────────┼──────────────────────────────┼───────────────────────┤
│ • 2x Jollof Rice Special│ • 1x Whole Grilled Croaker │ • 1x Pepper Soup Goat │
│   *Note: Extra pepper │   *Note: Pack separately    │   *Note: Very hot     │
│ • 1x Fried Plantain   │ • 2x Coleslaw                │                       │
├───────────────────────┼──────────────────────────────┼───────────────────────┤
│ [START PREPARING]     │ [MARK AS READY]              │ [BUMP / SERVE]        │
└───────────────────────┴──────────────────────────────┴───────────────────────┘
```

### 6.1 Automatic Sub-Ticket Routing
When waitstaff send an order containing both food and drinks:
- **Food Dishes** route exclusively to the **Kitchen KDS**.
- **Drinks & Cocktails** route exclusively to the **Bar KDS**.
- Neither kitchen sees the other's items, preventing confusion.

### 6.2 Ticket Lifecycle & Bumping
1. **New Incoming Ticket:** Appears on the left with an audible chime and a green header (`<10 mins`).
2. **Start Preparing:** Tap the ticket or click **Start Preparing**. The ticket border turns yellow.
3. **Mark as Ready:** When plating is complete, click **Mark Ready**. A notification chimes on the waiter's tablet that food is ready for pickup.
4. **Bump:** When the food leaves the kitchen pass, click **Bump**. The ticket archives from the active screen.

---

## 7. Customer Facing Display (CFD)

Designed for dual-monitor POS setups where a secondary screen faces the customer (`#/cfd`).

### 7.1 Launching the CFD
- On the Main Station navigation bar, click the **Launch CFD** button.
- The system automatically launches a clean, dedicated secondary monitor window on HDMI 2.

### 7.2 CFD Visual Experience
1. **Idle State (Welcome Screen):** Displays a high-definition image carousel of signature dishes and cocktails, alongside venue welcome messages.
2. **Active Order Mirroring:** As the cashier scans or taps items, the right side displays the order summary, quantities, unit prices, subtotal, and tax.
3. **Smooth Item Auto-Scroll:** When orders exceed the screen height (e.g. 8+ items), the screen automatically pans down smoothly so customers can view every line item, pauses at the bottom, and gently rolls back up.
4. **Live Scan-to-Pay:** Shows the dynamic bank account details and payment QR code.
5. **Payment Confirmed Celebration:** When payment is complete, an animated green badge confirms payment for 8 seconds before returning smoothly to the welcome carousel.

---

## 8. Transactions & Receipt Re-Printing

The Transactions module (`#/transactions`) serves as the venue ledger.

### 8.1 Finding Past Orders
- Filter transactions by **Date Range**, **Cashier / Staff**, **Payment Method**, or **Workspace**.
- Use the search bar to locate specific receipt numbers (e.g. `#104`).

### 8.2 Re-Printing Receipts
1. Click on any past transaction card.
2. Review the itemized breakdown.
3. Click **Re-Print Receipt**. The thermal printer will print an exact duplicate stamped with *"DUPLICATE RECEIPT"* for auditing.

### 8.3 Voids & Refunds
1. Only Managers and SuperAdmins can authorize refunds.
2. Click **Issue Refund** on the transaction card.
3. Enter the Manager PIN and select the reason for void/refund (e.g. *"Wrong Item Ordered"*, *"Customer Cancelled"*).
4. The transaction status updates to `REFUNDED` and stock is optionally restored.

---

## 9. Cash Drawer Audits: X-Report & Z-Report

### 9.1 The Master Drawer Architecture
All cash collected across registers and waiter tablets flows logically into the workspace **Master Drawer**. The designated **Cash Handler** is responsible for physical drawer reconciliation.

### 9.2 The Mid-Shift X-Report (Audit Without Closing)
- **When to use:** Whenever a manager wants to inspect cash on hand, change shifts, or audit the drawer mid-day.
- **Steps:**
  1. Go to **Dashboard** or **Transactions**.
  2. Click **Cash Drawer Audit (X-Report)**.
  3. The thermal printer prints the current gross sales, cash count, card count, and transfer totals.
  4. The register **does not reset**, and orders continue normally.

### 9.3 The End-of-Day Z-Report (Official Daily Close)
- **When to use:** At venue closing time.
- **Enforcement:** The register cannot be opened tomorrow until the current shift Z-Report is completed.
- **Steps:**
  1. Click **End Shift / Z-Report** on the dashboard.
  2. Physically count all paper cash and coins in the drawer.
  3. Enter the counted physical cash amount into the prompt.
  4. Enter the **Manager PIN** to authorize closing.
  5. The printer prints the official **Z-Report** detailing:
     - Opening Float
     - Gross & Net Sales
     - Payment Breakdown (Cash, Card, Transfer)
     - Over / Short Variance calculation
  6. Shift totals reset to zero for the next morning.

---

## 10. Staff Management & Fingerprint Enrollment

Accessed via **Staff** (`#/staff`).

### 10.1 Adding New Employees
1. Click **+ Add Staff Member**.
2. Enter Full Name, Role (`Waiter`, `Cashier`, `Chef`, `Manager`), Phone, and assign a unique **4-digit PIN**.
3. Toggle the **Cash Handler** switch if this employee is authorized to handle the Master Cash Drawer.
4. Click **Save Staff Profile**.

### 10.2 Biometric Fingerprint Enrollment
1. Connect the ZK9500 scanner to the PC.
2. On the staff profile card, click **Enroll Fingerprint**.
3. Have the employee place their right index finger on the scanner 3 consecutive times when prompted.
4. The system confirms: *"Biometric Template Saved Successfully"*.
5. The employee can now clock in instantly using their fingerprint.

---

## 11. Inventory & Stock Control

Accessed via **Inventory** (`#/inventory`).

### 11.1 Stock Tracking
- **Menu Items:** Items sold directly (e.g. bottled beverages, canned soft drinks, wines).
- **Raw Ingredients:** Bulk stock used in food prep (e.g. Rice bags, Cooking Oil, Meat KG).

### 11.2 Automated Recipe Deduction
When an order for *"Grilled Catfish"* is completed, RMS automatically decrements 1 Catfish portion and associated seasoning portions from raw inventory.

### 11.3 Low Stock Alerts & Reorders
- Items with stock below their defined minimum threshold highlight in **Warning Amber**.
- Click **Generate Purchase Order** to export a restock shopping list for suppliers.

---

## 12. Reports & Business Analytics

Accessed via **Reports** (`#/reports`).

### 12.1 Real-Time Analytics Cards
- **Total Revenue:** Gross earnings for the selected period.
- **Average Ticket Size:** Average spend per customer table.
- **Top Category:** Best-performing department (Food vs Bar).

### 12.2 Visual Charts & Trends
- **Hourly Sales Velocity:** Identifies peak rush hours (e.g. 7:00 PM – 10:00 PM) to assist with staff scheduling.
- **Best Sellers Ranking:** Lists top 10 dishes and drinks by volume and profitability.
- **Payment Breakdown Pie Chart:** Proportions of Cash vs Card vs Bank Transfer.

---

## 13. System Settings & Hardware Configuration

Accessed via **Settings** (`#/settings`).

### 13.1 Workspace Branding & Bank Details
- **Business Name, Email, Phone:** Printed on customer receipt headers.
- **Bank Transfer Accounts:** Configure multiple bank accounts (Bank Name, Account Name, Account Number) displayed on the Checkout screen and CFD.
- **Business Logo:** Upload JPG/PNG logos for receipt branding and customer display headers.

### 13.2 Printer Discovery & Setup
1. Connect thermal printers via USB or Ethernet.
2. Click **Settings → Printers → Auto-Detect Printers**.
3. Select the discovered **Xprinter XP-80** or ESC/POS printer.
4. Assign printer roles:
   - **Cashier Printer:** Prints customer bills and kicks the cash drawer.
   - **Kitchen Printer:** Prints food tickets in the kitchen.
   - **Bar Printer:** Prints drink chits at the bar counter.

---

## 14. Remote Windows Registers & Android Tablets

### 14.1 Remote Windows PCs (`RMS-Client.exe`)
To add a second or third register PC:
1. Copy **`RMS-Client.exe`** to the remote computer (no `.env` needed).
2. Double-click to launch.
3. On first launch, enter:
   - **Main Station Link:** `http://<Host-PC-IP>:8080` (or your Cloudflare tunnel link).
   - **Register Name:** (e.g. *"Bar Register 2"*).
4. The native POS screen opens, connecting to the host database.

### 14.2 Android Waiter Tablets (`RMS-POS-Android.apk`)
1. Copy **`RMS-POS-Android.apk`** to the tablet and install it.
2. Open **RMS POS Waiter App**.
3. Enter the server link displayed on your Main Station settings.
4. Waitstaff can now take orders table-side.

---

## 15. Daily Checklists & Troubleshooting Guide

### 15.1 Morning Opening Checklist
- [ ] Turn on Main Station PC and launch **`RMS-NATIVE.exe`**.
- [ ] Verify thermal receipt printer has paper and green power LED is lit.
- [ ] Click **Launch CFD** on the top navigation bar to activate the customer screen on Monitor 2.
- [ ] Have all morning staff clock in on the **ZK9500 Biometric Scanner**.
- [ ] Open the POS, declare the opening cash float, and begin service.

### 15.2 Evening Closing Checklist
- [ ] Ensure all open tables on the floor plan have settled their bills.
- [ ] Ensure all tickets on the KDS have been completed or bumped.
- [ ] Run the **End-of-Day Z-Report**, count the physical cash drawer, and input figures with Manager PIN.
- [ ] Have all staff clock out via the biometric scanner.
- [ ] Safely shut down client terminals and the main server.

### 15.3 Troubleshooting Quick Guide
| Issue | Probable Cause | Immediate Remedy |
|---|---|---|
| **Receipt printer not printing** | USB cable loose or out of paper | Check paper roll orientation; reconnect USB; ensure printer is ON. |
| **Fingerprint not recognized** | Finger too dry, wet, or misaligned | Wipe finger; place flat with gentle pressure; use SuperAdmin Override if necessary. |
| **CFD not showing on 2nd monitor** | Windows display mode set to "Duplicate" | Press <kbd>Win</kbd> + <kbd>P</kbd> on Windows, select **"Extend"**, then click **Launch CFD**. |
| **Tablet says "Connecting..."** | Wi-Fi network disconnected | Verify tablet is connected to the same venue Wi-Fi network as the Main PC. |
| **Internet went down** | ISP outage | **Do not panic!** RMS is 100% offline-first. Continue taking orders, printing receipts, and ringing customers normally. Sync resumes automatically when internet returns. |

---
*Manual Version 1.0 — Documented for UJ Kitchen & Bar Operations.*
