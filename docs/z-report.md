# Unified Master Drawer & Z-Report Architecture

## 1. Core Concept: Option 3 (Master Drawer)
The system completely ignores which tablet processed the cash payment. If any staff member settles a cash bill on any tablet, the system logically pools that cash into one unified Master Drawer per workspace.
- **Regular Staff:** Can process cash payments, but physically hand the cash to the designated "Cash Handler".
- **Financial Benefit:** Centralized, stabilized revenue reporting with zero fragmentation across tablets.

## 2. Staff Configuration
- **Database:** The `staff` table will include a new boolean column (e.g., `can_handle_cash` or `is_cash_manager`).
- **Staff Directory UI:** A toggle switch ("Handle Cash / Z-Report Manager") allows Managers to designate who is in charge of the drawer.
- **Multiple Handlers:** A workspace can have multiple designated Cash Handlers to ensure smooth shift transitions without keeping customers waiting.

## 3. Clock-Out & Reporting Enforcements

### Regular Staff (Non-Cash Handlers)
1. **Open Orders:** When attempting to clock out with pending orders they started, the system triggers the existing modal (*"shea you no go clear those bills first"*). If they select *"I go run am later"*, the system permits the clock-out, leaving the orders active for the rest of the team.
2. **Reporting:** They generate a **Personal Shift Summary (X-Report)** detailing only what they processed.
3. **Tips:** Tips are recorded individually based on the `staff_id` attached to the payment.

### Cash Handlers (The Z-Report Managers)
1. **Reporting:** They generate their own Personal Shift Summary PLUS the **Global Z-Report**.
2. **Clock-Out Enforcement:** They are physically blocked from their final clock-out until the Global Z-Report is successfully submitted.
3. **Auto-Timeout Exclusion:** Unlike regular staff, Cash Handlers do NOT get auto-clocked out after 20 minutes. Instead, they receive a persistent toast notification every 3 minutes reminding them to submit the Z-Report.
4. **Shift Handoffs:** When a morning Cash Handler's shift ends, they submit a Global Z-Report to zero out the morning session. This instantly starts a fresh session for the evening Cash Handler already on duty.
5. **Simultaneous Clock-Outs:** If multiple Cash Handlers share the exact same shift block, the **LAST** Cash Handler to clock out is responsible for the Global Z-Report.
6. **Emergency Override:** If a Cash Handler leaves abruptly, a Superadmin/Manager can use the dashboard to override the Z-Report or instantly re-assign the Cash Handler toggle to another active staff member.

### Opening Float & Close-Shift Flow
1. **Opening Float (no default):** There is no pre-filled float. The first time a Cash Handler opens the POS for a shift (including right after a Z-Report resets it) they are prompted for the opening float; entering `0` is allowed. Changing it mid-shift needs manager approval.
2. **Float is mandatory to close:** A shift cannot be closed while the opening float was never entered. The Close Shift modal blocks and asks for the float first.
3. **Single Close Shift button:** The last Cash Handler on duty sees only **Close Shift (Z-Report)** (no Log Out). Waiters, and a Cash Handler handing off to another on-duty Cash Handler, still see Log Out.
4. **Manager PIN every time:** Closing a shift always needs a Superadmin/Manager PIN, balanced or not.
5. **Result:** The Cash Handler's shift-sales pill returns to zero and one full-screen message says to clock out with the fingerprint scanner. It also confirms the Z-Report reached the server, which refuses the fingerprint clock-out until it has it.

## 4. Tips & Financials
- **Personal Reports:** Show exactly what the individual earned in tips.
- **Global Z-Report:** Aggregates all cash, card, mobile transfers, and tips across the entire workspace for that shift block. Tips can be broken down per staff member within the Global Z-Report.
- **Shortages:** If the physical drawer is short, the shortage is documented against the Global Z-Report session, though individual blame cannot be assigned automatically since all staff pool cash.

---
*Note: This document will be constantly updated as implementation details and database structures are locked in.*
