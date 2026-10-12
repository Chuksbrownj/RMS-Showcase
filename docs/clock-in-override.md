# Superadmin Clock-In Override Specification & Implementation Plan

## 1. Overview
In the RMS application, staff must clock in before they can sign into the Point of Sale (POS) to process orders. Normally, clock-in is conducted via biometric fingerprint hardware (ZKTeco scanner). However, when the hardware is down, disconnected, or an employee's fingerprint is unreadable, staff must not be blocked from working.

Based on operational workflow where **Superadmins are logged into their own tablets**, the primary mechanism is a **Direct 1-Click Override on the Shift Roster**. 

A Superadmin can simply click an **`[Override Clock-In]`** button directly on any rostered staff member's shift card for TODAY. It **instantly clocks them in** with the default reason `"Superadmin Manual Override"`—**without requiring PIN entry or modal popups**.

---

## 2. Core Principles & Workflow

### 2.1 The Tablet-First Roster Workflow (Primary)
1. **Context**: Superadmin is logged into RMS on their tablet and opens **Staff Management → Shift Scheduling / Roster** (or Attendance).
2. **Identification**: On **TODAY's** schedule column:
   - Staff who have already clocked in show a green status (clocked-in time displayed).
   - Staff who have a shift scheduled today but are **not yet clocked in** show an action button:
     ```html
     [⚡ Override Clock-In]
     ```
3. **Instant 1-Click Execution**:
   - Superadmin taps **`[Override Clock-In]`**.
   - No PIN prompt is required (the Superadmin is already verified in session).
   - The app immediately dispatches `POST /api/v1/time/clock-in-override` with:
     - `staff_id`: target employee ID
     - `reason`: `"Superadmin Manual Override"`
   - The server creates the shift with `manual_override = true`, `override_reason = "Superadmin Manual Override"`, and `override_by = <Superadmin Name>`.
   - The server broadcasts real-time WebSocket events (`USER_CLOCKED_IN` and `STAFF_UPDATED`).
   - A success toast (~2.7s) confirms: *"Clocked in [Staff Name] via Superadmin Override"*.
4. **Immediate Staff Access**:
   - The staff member at the front counter POS terminal is now clocked in.
   - They immediately switch to the **Login** tab on the terminal, enter their 4-digit PIN, and access the POS.

### 2.2 Terminal Timeclock Kiosk Fallback (Secondary)
- If a Superadmin is standing directly at a standalone POS terminal without their tablet:
  - On the **Timeclock** tab (`#mode-timeclock` in `frontend/js/screens/login.js`), an **"Admin Override Clock-In"** button allows entering the 4-digit Superadmin PIN to clock in the selected staff member on the spot.

---

## 3. Database & Models Specification

### 3.1 SQLite Schema (`internal/database/db_sqlite.go`)
Extend the `shifts` table:
```sql
ALTER TABLE shifts ADD COLUMN manual_override INTEGER DEFAULT 0;
ALTER TABLE shifts ADD COLUMN override_reason TEXT DEFAULT '';
ALTER TABLE shifts ADD COLUMN override_by TEXT DEFAULT '';
```

### 3.2 Go Models (`internal/models/shift.go`)
```go
type Shift struct {
    ID             string      `json:"id"`
    StaffID        string      `json:"staff_id"`
    ClockInTime    time.Time   `json:"clock_in_time"`
    ClockOutTime   *time.Time  `json:"clock_out_time,omitempty"`
    Status         ShiftStatus `json:"status"`
    LatenessMins   int         `json:"lateness_mins"`
    IsLate         bool        `json:"is_late"`
    ShiftLabel     string      `json:"shift_label,omitempty"`
    ScheduledStart string      `json:"scheduled_start,omitempty"`
    ScheduledEnd   string      `json:"scheduled_end,omitempty"`
    EarlyLeaveMins int         `json:"early_leave_mins"`
    IsEarlyLeave   bool        `json:"is_early_leave"`
    IsResume       bool        `json:"is_resume,omitempty"`
    
    // Override Metadata
    ManualOverride bool        `json:"manual_override"`
    OverrideReason string      `json:"override_reason,omitempty"`
    OverrideBy     string      `json:"override_by,omitempty"`
}

type ClockInMeta struct {
    LatenessMins   int    `json:"lateness_mins"`
    IsLate         bool   `json:"is_late"`
    ShiftLabel     string `json:"shift_label,omitempty"`
    ScheduledStart string `json:"scheduled_start,omitempty"`
    ScheduledEnd   string `json:"scheduled_end,omitempty"`
    
    // Override Metadata
    ManualOverride bool   `json:"manual_override"`
    OverrideReason string `json:"override_reason,omitempty"`
    OverrideBy     string `json:"override_by,omitempty"`
}
```

---

## 4. Backend API Endpoint

### `POST /api/v1/time/clock-in-override`
* **Authentication**:
  - **Authenticated Session (Tablet)**: Handled via Bearer JWT with `role: SUPERADMIN` or `ADMIN`. Uses the logged-in user's name as `override_by`.
  - **Unauthenticated Kiosk**: Handled via `superadmin_pin` (standard 4-digit PIN) verified against `AuthenticateManagerByPin`.
* **Request Payload**:
  ```json
  {
    "staff_id": "emp_001",
    "reason": "Superadmin Manual Override",
    "superadmin_pin": "0000" // (Optional if Bearer JWT is already present)
  }
  ```
* **Processing**:
  1. Validate caller identity: authenticated Superadmin/Admin or valid 4-digit Superadmin PIN.
  2. Verify staff member exists, is active, and is not already clocked in.
  3. Clock staff in with:
     - `ManualOverride = true`
     - `OverrideReason = "Superadmin Manual Override"`
     - `OverrideBy = <Superadmin Name>`
  4. Write entry to `manager_overrides` audit log table.
  5. Broadcast WebSocket event to all connected tablets and terminals.
* **Response**:
  ```json
  {
    "success": true,
    "message": "Staff member clocked in successfully via Superadmin override",
    "shift_id": "shift_12345",
    "staff": {
      "id": "emp_001",
      "name": "Jenny Wilson",
      "role": "WAITER"
    },
    "override_by": "Superadmin Root"
  }
  ```

---

## 5. Frontend Implementation

### 5.1 Roster View (`frontend/js/screens/staff.js`)
* In `renderSchedule()` under the **TODAY** column:
  - Check if `staffStore.isClockedIn(shift.employeeId)` is false.
  - If false and current user is `SUPERADMIN` or `ADMIN`:
    - Render a compact quick-action button on the shift card:
      ```html
      <button class="btn-roster-override" data-staff-id="${s.employeeId}" data-staff-name="${s.employeeName}">
        <span class="material-symbols-outlined" style="font-size:13px;">flash_on</span>
        Clock In
      </button>
      ```
  - When clicked:
    - Button changes to a brief spinning spinner (`Clocking in...`).
    - Dispatches API call to `/api/v1/time/clock-in-override`.
    - Updates store, card turns to clocked-in status, and displays a toast (~2.7s).

### 5.2 Attendance & History View (`frontend/js/screens/staff.js`)
* Any shift with `manual_override: true` renders an amber tag:
  `[OVERRIDE]` with tooltip: `"Superadmin Manual Override by {override_by}"`.

### 5.3 Kiosk Terminal Fallback (`frontend/js/screens/login.js`)
* On `#mode-timeclock`, add `"Admin Override Clock-In"` button with 4-digit PIN prompt for when Superadmin is directly at the POS terminal.

---

## 6. Implementation Summary

| Area | Key Action |
| :--- | :--- |
| **Database** | Add `manual_override`, `override_reason`, `override_by` to `shifts` table in `internal/database/db_sqlite.go`. |
| **Go Models** | Add override fields to `models.Shift` and `models.ClockInMeta` in `internal/models/shift.go`. |
| **Handler** | Add `ClockInOverride` handler in `internal/attendance/handler.go` supporting both Bearer JWT and 4-digit PIN. |
| **Router** | Register route `/api/v1/time/clock-in-override` in `internal/server/router.go`. |
| **Staff Roster UI** | Add 1-click `[⚡ Clock In]` button on TODAY's shift cards in `frontend/js/screens/staff.js` for Superadmins. |
| **Attendance UI** | Display amber `[OVERRIDE]` badge on overridden shifts in `frontend/js/screens/staff.js`. |
| **Terminal Fallback**| Add 4-digit PIN override modal on Timeclock tab in `frontend/js/screens/login.js`. |
