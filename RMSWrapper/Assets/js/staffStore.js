/**
 * staffStore.js — Global Staff Management & Auto-Roster Store
 * Manages employees, roles, schedule assignments, and clock-in validation.
 *
 * Exposes:
 *   - employees CRUD
 *   - roles CRUD
 *   - schedule (roster) with add/remove shift blocks
 *   - validateClockIn(pin, currentTime) → boolean
 *   - generateRoster(startDate, endDate, staffList) → schedule[]
 */

import { auditLogStore } from './utils/auditLogStore.js';
import { listStaff, createStaff, updateStaff, deleteStaff, getSettings, updateSettings, getPublicStaffRoster } from './api.js';
import { ws } from './ws.js';
import { isAuthenticated, getToken, getWorkspaceId, getRole, Roles, getCurrentUser, clearSession } from './auth.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

/** Toast helper injected globally by main.js. Guarded so this module also loads standalone. */
function showToast(message, type = 'info') {
  if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
    window.showToast(message, type);
  }
}

const STORAGE_KEY = 'rms_staff_data_v2';

/* ── Seed Data ──────────────────────────────────────────────────────────── */

const SEED_ROLES = [
  { id: 'role_waiter',        name: 'WAITER',          label: 'Waitstaff',   color: '#4ACF8E', hourlyWage: 14.50 },
  { id: 'role_chef_bartender', name: 'CHEF_BARTENDER', label: 'Chef/Bartender', color: '#FF6B35', hourlyWage: 18.00 },
  { id: 'role_manager',       name: 'MANAGER',         label: 'Manager',     color: '#FFB703', hourlyWage: 22.00 },
  { id: 'role_superadmin',    name: 'SUPERADMIN',      label: 'Superadmin',  color: '#B7C4FF', hourlyWage: 25.00 },
];

/* ── Staff Roster: no local seed ─────────────────────────────────────────── */
/*
 * There is deliberately no SEED_EMPLOYEES list.
 *
 * The previous build shipped 12 hard-coded placeholder employees (Jenny Wilson,
 * Marco Esposito, Sam Okafor, ...) and used them as the initial value of
 * state.employees. Any client that started with an empty localStorage therefore
 * rendered those invented people in Staff Management > Directory even though
 * they do not exist in the database — most visibly on the Android APK, whose
 * WebView profile is wiped on every reinstall.
 *
 * The backend database is the single source of truth for staff. The frontend
 * starts empty and is populated by syncWithBackend() / syncPublicRoster().
 * `generateRoster()` therefore also defaults to an empty staff list.
 */

/* ── Helpers ─────────────────────────────────────────────────────────────── */

function generateId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function toISODate(d) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getWeekday(d) {
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
}

function getWeekKey(d) {
  const date = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const day = date.getDay(); // 0 is Sun, 1 is Mon, ... 6 is Sat
  const diff = date.getDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(date.getFullYear(), date.getMonth(), diff);
  return toISODate(monday);
}

function addDays(d, n) {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

/* ── Auto-Roster Generator ──────────────────────────────────────────────── */

/**
 * Required shifts per day-of-week for each role.
 * Values = minimum staff needed during the shift.
 */
const SHIFTS_REQUIRED = {
  Mon: { WAITER: 3, CHEF_BARTENDER: 2, MANAGER: 1 },
  Tue: { WAITER: 3, CHEF_BARTENDER: 2, MANAGER: 1 },
  Wed: { WAITER: 3, CHEF_BARTENDER: 2, MANAGER: 1 },
  Thu: { WAITER: 3, CHEF_BARTENDER: 2, MANAGER: 1 },
  Fri: { WAITER: 4, CHEF_BARTENDER: 2, MANAGER: 1 },
  Sat: { WAITER: 4, CHEF_BARTENDER: 2, MANAGER: 1 },
  Sun: { WAITER: 2, CHEF_BARTENDER: 1, MANAGER: 0 },
};

export const DEFAULT_SHIFT_CONFIGS = [
  { id: 'morning', label: 'Morning Shift', enabled: true, startTime: '08:00', endTime: '16:00' },
  { id: 'afternoon', label: 'Afternoon Shift', enabled: true, startTime: '14:00', endTime: '22:00' },
  { id: 'night', label: 'Night Shift', enabled: false, startTime: '22:00', endTime: '06:00' },
];

export function calculateShiftHours(start, end) {
  if (!start || !end) return 8;
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  let durationMinutes = (eh * 60 + em) - (sh * 60 + sm);
  if (durationMinutes < 0) durationMinutes += 24 * 60; // overnight shift crossing midnight
  return Number((durationMinutes / 60).toFixed(1)) || 8;
}

/**
 * Checks whether two shift time intervals overlap.
 * Correctly accounts for shifts that cross midnight.
 */
export function timesOverlap(startA, endA, startB, endB) {
  if (!startA || !endA || !startB || !endB) return true;
  const parseMin = (t) => {
    const parts = String(t).split(':').map(Number);
    return (parts[0] || 0) * 60 + (parts[1] || 0);
  };
  let sA = parseMin(startA);
  let eA = parseMin(endA);
  if (eA <= sA) eA += 24 * 60; // overnight crossing midnight
  let sB = parseMin(startB);
  let eB = parseMin(endB);
  if (eB <= sB) eB += 24 * 60; // overnight crossing midnight

  return Math.max(sA, sB) < Math.min(eA, eB);
}

/**
 * Standard shift time blocks fallback.
 */
const SHIFT_BLOCKS = [
  { id: 'morning', label: 'Morning', start: '08:00', end: '16:00', hours: 8 },
  { id: 'afternoon', label: 'Afternoon', start: '14:00', end: '22:00', hours: 8 },
  { id: 'night', label: 'Night', start: '22:00', end: '06:00', hours: 8 },
];

/**
 * Generates a roster for the given date range with customizable shift times and role targets.
 * Guarantees that no staff member ever receives double/overlapping shifts on the same day.
 * @param {string} startDate ISO date string (YYYY-MM-DD)
 * @param {string} endDate   ISO date string (YYYY-MM-DD)
 * @param {Array}  [staffList] Array of employee objects (or uses seed data)
 * @param {Array}  [targetRoles] Array of role names to include
 * @param {Array}  [customShiftConfigs] Configurable shift blocks [{id, label, enabled, startTime, endTime}]
 * @param {number} [targetOffDays=2] Target off-days per week (0-6)
 * @returns {Array} Array of shift objects
 */
export function generateRoster(startDate, endDate, staffList = null, targetRoles = null, customShiftConfigs = null, targetOffDays = 2, targetWorkspaceId = '', maxWeeklyHours = 40) {
  // Default to an empty list (not a hard-coded seed): the roster generator must
  // only ever schedule real staff loaded from the backend.
  const employees = (staffList || []).filter(e => {
    if (e.status !== 'active') return false;
    if (e.workspace_id === 'GLOBAL') return false;
    if (targetWorkspaceId && e.workspace_id && e.workspace_id !== targetWorkspaceId && e.workspace_id !== 'GLOBAL') return false;
    return true;
  });
  const schedule = [];
  const weeklyHoursLimit = (typeof maxWeeklyHours === 'number' && maxWeeklyHours > 0) ? maxWeeklyHours : 40;

  // Filter custom shift blocks (only enabled ones)
  const activeBlocks = (customShiftConfigs && customShiftConfigs.filter(b => b.enabled).length > 0)
    ? customShiftConfigs.filter(b => b.enabled).map(b => ({
        id: b.id,
        label: b.label || b.id.toUpperCase(),
        start: b.startTime || b.start || '08:00',
        end: b.endTime || b.end || '16:00',
        hours: calculateShiftHours(b.startTime || b.start, b.endTime || b.end)
      }))
    : SHIFT_BLOCKS;

  const start = new Date(startDate + 'T00:00:00');
  const end = new Date(endDate + 'T23:59:59');

  // Group dates by distinct weeks (Monday-Sunday)
  const weeksMap = new Map();
  let curr = new Date(start);
  while (curr <= end) {
    const wKey = getWeekKey(curr);
    if (!weeksMap.has(wKey)) {
      weeksMap.set(wKey, []);
    }
    weeksMap.get(wKey).push(new Date(curr));
    curr = addDays(curr, 1);
  }

  const dailyAssignments = {};
  const maxWorkingDays = Math.max(1, 7 - targetOffDays);

  // Process week by week
  for (const [weekKey, daysInWeek] of weeksMap.entries()) {
    // Reset accumulators at the start of each week
    const hoursWorked = {};
    const daysWorked = {};
    employees.forEach(e => {
      hoursWorked[e.id] = 0;
      daysWorked[e.id] = 0;
    });

    const unassignedSlots = [];

    // PASS 1: Ideal Scenario (1 shift per employee per day within normal weekly limits)
    for (const d of daysInWeek) {
      const dayName = getWeekday(d);
      const dateStr = toISODate(d);
      dailyAssignments[dateStr] = dailyAssignments[dateStr] || new Set();

      const required = SHIFTS_REQUIRED[dayName] || { WAITER: 2, CHEF_BARTENDER: 1, MANAGER: 0 };

      for (const [roleName, count] of Object.entries(required)) {
        if (count === 0) continue;
        if (targetRoles && Array.isArray(targetRoles) && !targetRoles.includes(roleName)) continue;

        for (let i = 0; i < count; i++) {
          const block = activeBlocks[i % activeBlocks.length];
          
          const eligible = employees.filter(e =>
            e.role === roleName &&
            !dailyAssignments[dateStr].has(e.id) &&
            !schedule.some(s => s.employeeId === e.id && s.date === dateStr && timesOverlap(s.startTime, s.endTime, block.start, block.end)) &&
            (hoursWorked[e.id] + block.hours <= weeklyHoursLimit) &&
            (daysWorked[e.id] < maxWorkingDays)
          );

          if (eligible.length > 0) {
            // Sort by lowest hours, then lowest days, then random tie-breaker
            eligible.sort((a, b) => {
              if (hoursWorked[a.id] !== hoursWorked[b.id]) return hoursWorked[a.id] - hoursWorked[b.id];
              if (daysWorked[a.id] !== daysWorked[b.id]) return daysWorked[a.id] - daysWorked[b.id];
              return Math.random() - 0.5;
            });
            
            const emp = eligible[0];
            schedule.push({
              id: generateId('shift'),
              employeeId: emp.id,
              employeeName: emp.name,
              role: emp.role,
              workspace_id: targetWorkspaceId || emp.workspace_id || '',
              date: dateStr,
              dayOfWeek: dayName,
              shiftBlock: block.id,
              shiftLabel: block.label,
              startTime: block.start,
              endTime: block.end,
              hours: block.hours,
              status: 'scheduled',
              isOverride: false,
              overrideReason: ''
            });
            dailyAssignments[dateStr].add(emp.id);
            hoursWorked[emp.id] += block.hours;
            daysWorked[emp.id] += 1;
          } else {
            // Record unfilled slot for Pass 2
            unassignedSlots.push({ dateStr, dayName, roleName, block });
          }
        }
      }
    }

    // PASS 2: Coverage Override (Assign off-duty staff on overtime/off-day, but NEVER double-book or overlap)
    for (const slot of unassignedSlots) {
      const { dateStr, dayName, roleName, block } = slot;
      
      const roleEmployees = employees.filter(e => e.role === roleName);
      if (roleEmployees.length === 0) continue; // No staff of this role exists

      // Prioritize staff of this role who do NOT already have a shift scheduled on this date
      const candidates = roleEmployees.filter(e => {
        // Must not already be assigned on this date
        if (dailyAssignments[dateStr].has(e.id)) return false;
        // Strict guard: must never overlap with any existing shift
        const hasOverlap = schedule.some(s => s.employeeId === e.id && s.date === dateStr && timesOverlap(s.startTime, s.endTime, block.start, block.end));
        return !hasOverlap;
      });

      if (candidates.length === 0) {
        // No staff available without double-booking or working two shifts at once.
        // Skip slot instead of creating duplicate impossible shifts.
        continue;
      }

      // Pick candidate with lowest current hours for the week
      candidates.sort((a, b) => {
        if (hoursWorked[a.id] !== hoursWorked[b.id]) return hoursWorked[a.id] - hoursWorked[b.id];
        return Math.random() - 0.5;
      });

      const emp = candidates[0];
      const willExceedHours = (hoursWorked[emp.id] + block.hours > weeklyHoursLimit);
      const willExceedDays = (daysWorked[emp.id] >= maxWorkingDays);
      
      let overrideReason = '⚠️ Coverage Override';
      if (willExceedHours && willExceedDays) {
        overrideReason = '⚠️ Overtime & Off-Day Override';
      } else if (willExceedHours) {
        overrideReason = `⚠️ Overtime Override (>${weeklyHoursLimit}h)`;
      } else if (willExceedDays) {
        overrideReason = '⚠️ Off-Day Override';
      }

      schedule.push({
        id: generateId('shift'),
        employeeId: emp.id,
        employeeName: emp.name,
        role: emp.role,
        workspace_id: targetWorkspaceId || emp.workspace_id || '',
        date: dateStr,
        dayOfWeek: dayName,
        shiftBlock: block.id,
        shiftLabel: block.label,
        startTime: block.start,
        endTime: block.end,
        hours: block.hours,
        status: 'scheduled',
        isOverride: true,
        overrideReason: overrideReason
      });
      dailyAssignments[dateStr].add(emp.id);
      hoursWorked[emp.id] += block.hours;
      daysWorked[emp.id] += 1;
    }
  }

  // Sort final schedule chronologically
  schedule.sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.startTime || '').localeCompare(b.startTime || ''));
  return schedule;
}

export const generateAutoRoster = generateRoster;

/* ── Seed Permissions ─────────────────────────────────────────────────── */

const PERMISSION_KEYS = [
  'View Dashboard', 'Manage Staff', 'Manage Inventory',
  'View Reports', 'Enter Orders', 'Override Prices',
  'Manage Roles', 'View Own Tables', 'Fulfill Orders',
  'Use UJ Assistant', 'View Salary Tab'
];

const SEED_PERMISSIONS = {
  SUPERADMIN: {
    'View Dashboard': true, 'Manage Staff': true, 'Manage Inventory': true,
    'View Reports': true, 'Enter Orders': true, 'Override Prices': true,
    'Manage Roles': true, 'View Own Tables': true, 'Fulfill Orders': true,
    'Use UJ Assistant': true, 'View Salary Tab': true,
  },
  MANAGER: {
    'View Dashboard': true, 'Manage Staff': true, 'Manage Inventory': true,
    'View Reports': true, 'Enter Orders': true, 'Override Prices': true,
    'Manage Roles': false, 'View Own Tables': true, 'Fulfill Orders': false,
    'Use UJ Assistant': true, 'View Salary Tab': true,
  },
  WAITER: {
    'View Dashboard': false, 'Manage Staff': false, 'Manage Inventory': false,
    'View Reports': false, 'Enter Orders': true, 'Override Prices': false,
    'Manage Roles': false, 'View Own Tables': true, 'Fulfill Orders': false,
    'Use UJ Assistant': false, 'View Salary Tab': true,
  },
  CHEF_BARTENDER: {
    'View Dashboard': false, 'Manage Staff': false, 'Manage Inventory': false,
    'View Reports': false, 'Enter Orders': false, 'Override Prices': false,
    'Manage Roles': false, 'View Own Tables': false, 'Fulfill Orders': true,
    'Use UJ Assistant': false, 'View Salary Tab': true,
  },
};

/* ── Store ───────────────────────────────────────────────────────────────── */

const MAX_MOVE_HISTORY = 50;

// Late-arrival grace period in whole minutes. Arriving up to this many minutes
// after a scheduled shift start is NOT recorded as lateness, so it never appears
// in the Salary & Lateness tab and never produces a pay deduction.
// Must stay in step with the backend's models.LatenessGraceMinutes.
const LATENESS_GRACE_MINUTES = 10;

class StaffStore {
  constructor() {
    this.LATENESS_GRACE_MINUTES = LATENESS_GRACE_MINUTES;
    this.listeners = new Set();
    this.state = this._load();
    this._moveHistory = [];
    this.isHydrating = false;
    
    ws.on('STAFF_UPDATED', (payload) => this.handleRealtimeUpdate(payload));
    ws.on('SETTINGS_UPDATED', (payload) => this.handleSettingsUpdate(payload));
    ws.on('ROSTER_UPDATED', (payload) => this.handleRosterUpdate(payload));
    ws.on('PERMISSIONS_UPDATED', (payload) => this.handlePermissionsUpdate(payload));
    ws.on('USER_CLOCKED_OUT', (payload) => {
      if (payload && payload.user_id) {
        if (this.state.clockedInStaff && this.state.clockedInStaff[payload.user_id]) {
          delete this.state.clockedInStaff[payload.user_id];
          this._save();
          this._notify();
        }
      }
    });
    
    // Listen for wipe broadcasts
    ws.on('ORDER_STATUS_CHANGED', (payload) => {
      if (payload && payload.action === 'WIPE') {
        this.clearOperationalData(payload.workspace_id || 'ALL');
      }
    });
    ws.on('SETTINGS_UPDATED', (payload) => {
      if (payload && payload.action === 'WIPE') {
        this.clearOperationalData(payload.workspace_id || 'ALL');
      }
    });

    // Auto-clockout and Z-Report reminders polling
    this._startAutoClockoutPolling();
  }

  /**
   * Clear operational runtime data for a workspace (schedule, timecards, etc.)
   * after a wipe. Keeps employee master list, roles and permissions intact.
   * @param {string} workspaceId - 'ALL' / '' to clear everything, or specific workspace
   */
  clearOperationalData(workspaceId) {
    const wsUpper = workspaceId ? workspaceId.toUpperCase().trim() : 'ALL';
    const isGlobal = !wsUpper || wsUpper === 'ALL' || wsUpper === 'GLOBAL';

    if (isGlobal) {
      // Clear all operational data across all workspaces
      this.state.schedule = [];
      this.state.clockedInStaff = {};
      this.state.completedShifts = [];
      this.state.salaryAdjustments = {};
      if (this.state.rostersByWorkspace) {
        Object.keys(this.state.rostersByWorkspace).forEach(k => {
          this.state.rostersByWorkspace[k] = [];
        });
      }
      if (this.state.publishMetaByWorkspace) {
        Object.keys(this.state.publishMetaByWorkspace).forEach(k => {
          this.state.publishMetaByWorkspace[k] = null;
        });
      }
    } else {
      // Clear only data for the specific workspace
      if (Array.isArray(this.state.schedule)) {
        this.state.schedule = this.state.schedule.filter(s => {
          const sws = (s.workspace_id || '').toUpperCase();
          return sws && sws !== wsUpper;
        });
      }
      if (Array.isArray(this.state.completedShifts)) {
        this.state.completedShifts = this.state.completedShifts.filter(s => {
          const sws = (s.workspace_id || '').toUpperCase();
          return sws && sws !== wsUpper;
        });
      }
      // Clear clocked-in staff for this workspace & reset shift sales
      if (this.state.clockedInStaff) {
        Object.keys(this.state.clockedInStaff).forEach((id) => {
          const emp = this.getEmployeeById(id);
          const empWs = (emp && emp.workspace_id) ? emp.workspace_id.toUpperCase().trim() : '';
          if (empWs === wsUpper) {
            delete this.state.clockedInStaff[id];
          } else {
            const rec = this.state.clockedInStaff[id];
            if (rec) {
              rec.shiftSales = 0;
              rec.orderCount = 0;
              rec.resumeCount = 0;
            }
          }
        });
      }
      // Clear roster for this workspace
      if (this.state.rostersByWorkspace && this.state.rostersByWorkspace[wsUpper]) {
        this.state.rostersByWorkspace[wsUpper] = [];
      }
      if (this.state.publishMetaByWorkspace && this.state.publishMetaByWorkspace[wsUpper]) {
        this.state.publishMetaByWorkspace[wsUpper] = null;
      }
    }

    // Always guarantee that all shift sales are zeroed out after a wipe
    this.resetAllShiftSales();
    console.info(`[StaffStore] Cleared operational data for workspace: ${wsUpper}`);
  }

  /**
   * Immediately resets shift sales to 0 for all clocked-in staff.
   */
  resetAllShiftSales() {
    if (this.state.clockedInStaff && typeof this.state.clockedInStaff === 'object') {
      Object.values(this.state.clockedInStaff).forEach(entry => {
        if (entry && typeof entry === 'object') {
          entry.shiftSales = 0;
          entry.orderCount = 0;
          entry.resumeCount = 0;
        }
      });
    }
    this._save();
    this._notify();
  }

  _startAutoClockoutPolling() {
    setInterval(() => {
      const now = new Date();
      const clockedIn = this.state.clockedInStaff || {};
      const todayStr = now.toISOString().slice(0, 10);
      const todaySchedule = this.getScheduleForDate(todayStr) || [];
      
      Object.entries(clockedIn).forEach(([id, data]) => {
        if (!data || data.clockOutTime || data.status === 'CLOSED') return;
        
        const emp = this.getEmployeeById(id);
        if (!emp) return;
        
        const lastActive = new Date(data.lastActiveTime || data.clockInTime);
        const minsInactive = (now - lastActive) / 60000;
        
        // Resolve scheduled shift end
        let scheduledEnd = data.scheduledEnd;
        let scheduledStart = data.scheduledStart;
        if (!scheduledEnd) {
          const empShift = todaySchedule.find(s => s.employeeId === id || s.employeeName === emp.name);
          if (empShift && empShift.endTime) {
            scheduledEnd = empShift.endTime;
            scheduledStart = empShift.startTime;
          }
        }
        
        let minsPastShiftEnd = 0;
        if (scheduledEnd) {
          const [eh, em] = scheduledEnd.split(':').map(Number);
          const end = new Date(now);
          end.setHours(eh, em, 0, 0);
          if (scheduledStart) {
            const [sh, sm] = scheduledStart.split(':').map(Number);
            if (eh < sh || (eh === sh && em < sm)) {
              // Overnight shift that crosses midnight
              end.setDate(end.getDate() + 1);
            }
          }
          if (now > end) {
            minsPastShiftEnd = (now - end) / 60000;
          }
        }
        
        // Auto-clockout MUST only occur when the staff member's scheduled shift has genuinely ended
        // AND the 20-minute grace period has passed (matching the backend attendance service).
        // Inactivity at a terminal during an active shift must NEVER clock staff out or close their shift.
        const shouldAutoClockout = scheduledEnd ? (minsPastShiftEnd >= 20) : false;
        
        if (shouldAutoClockout) {
          if (this.isCashHandler(id)) {
            // Only nag while a Z-Report is genuinely still owed. Once it is
            // submitted, the only thing left is the fingerprint clock-out.
            if (this._zReportPendingProbe && !this._zReportPendingProbe()) return;
            // Toast every 3 mins for cash handlers
            if (!data._lastToastTime || (now - new Date(data._lastToastTime)) / 60000 >= 3) {
              if (typeof window.showToast === 'function') {
                window.showToast(`Reminder for ${emp.name}: Shift ended over 20m ago. Please submit the Z-Report!`, 'warning', 3000, {
                  workspace: emp.workspace || emp.workspace_id || '',
                  staffId: id,
                  staffOnly: true,
                  private: true
                });
              }
              data._lastToastTime = now.toISOString();
            }
          } else {
            // Auto clock-out regular staff
            console.log(`[AutoClockout] Clocking out ${emp.name} (Inactivity: ${Math.round(minsInactive)}m, Past End: ${Math.round(minsPastShiftEnd)}m)`);
            this.clockOut(id);
            this._save();
            this._notify();
            
            // 1. Tell backend to close shift
            const token = getToken();
            if (token) {
              fetch('/api/v1/time/clock-out', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({ user_id: id, force: true })
              }).catch(() => {});
            }

            // 2. Broadcast across WebSocket so remote terminals log out this staff member
            try {
              ws.send({
                type: 'FORCE_LOGOUT',
                payload: {
                  user_id: id,
                  reason: `Your shift ended at ${scheduledEnd || 'scheduled time'} and 20 minutes grace period has passed. You have been clocked out.`
                }
              });
              ws.send({
                type: 'USER_CLOCKED_OUT',
                payload: { user_id: id }
              });
            } catch (_) {}
            
            // 3. Log them out of the POS terminal if active server
            if (typeof window.posStore !== 'undefined' && window.posStore.getServer()?.id === id) {
              window.posStore.clearServer();
              const serverModal = document.getElementById('pos-server-switcher-modal');
              if (serverModal) serverModal.style.display = 'none';
              
              const posEl = document.getElementById('screen-pos');
              if (posEl && posEl.classList.contains('screen--active')) {
                if (typeof window.updateServerPill === 'function') window.updateServerPill(posEl);
                if (typeof window.updateTableInfo === 'function') window.updateTableInfo(posEl);
              }
            }

            // 4. If current device is logged in as this staff member, kick out immediately to login screen!
            const currentUser = getCurrentUser();
            const currentId = currentUser?.id || currentUser?.sub || currentUser?.user_id;
            if (currentId === id) {
              if (typeof window.showToast === 'function') {
                window.showToast(`Your shift ended at ${scheduledEnd || 'scheduled time'}. You have been automatically clocked out.`, 'error', 3000, {
                  workspace: emp.workspace || emp.workspace_id || '',
                  staffId: id,
                  staffOnly: true,
                  private: true
                });
              }
              setTimeout(() => {
                import('./auth.js').then(auth => {
                  auth.clearSession();
                  window.location.hash = '#/login';
                  window.location.reload();
                });
              }, 400);
            }
          }
        }
      });
    }, 15000); // Check every 15 seconds
  }

  async syncPublicRoster() {
    try {
      const data = await getPublicStaffRoster();
      if (!data) return false;
      let updated = false;
      if (Array.isArray(data.staff) && data.staff.length > 0) {
        const currentPins = {};
        const existingById = new Map();
        (this.state.employees || []).forEach(e => {
          if (!e || !e.id) return;
          existingById.set(e.id, e);
          if (e.pin) currentPins[e.id] = e.pin;
        });

        // The public roster endpoint is intentionally narrow (id, name, role,
        // status, avatar) so it can be served without authentication. It does
        // NOT carry workspace_id. Replacing the employee list with it wholesale
        // therefore wiped every workspace assignment and made the Directory fall
        // back to "GLOBAL" on the next refresh.
        //
        // Merge instead: start from the record we already know about, then overlay
        // only the fields the server actually sent. Local fields the narrow
        // endpoint omits (workspace_id, payType, hourlyWage, contact details,
        // fingerprint_template, ...) survive the round trip.
        this.state.employees = data.staff.map(remote => {
          const known = existingById.get(remote.id) || {};
          const merged = { ...known, ...remote };
          // Never let the narrow payload blank a field we already had.
          if (remote.workspace_id === undefined && known.workspace_id !== undefined) {
            merged.workspace_id = known.workspace_id;
          }
          merged.pin = currentPins[remote.id] || remote.pin || known.pin || '';
          return merged;
        });
        updated = true;
      }
      if (Array.isArray(data.schedule)) {
        this.state.schedule = data.schedule;
        updated = true;
      }
      if (data.rosterPublishStatus && typeof data.rosterPublishStatus === 'object') {
        this.state.rosterPublishStatus = data.rosterPublishStatus;
        updated = true;
      }
      if (typeof data.rosterTargetOffDays === 'number') {
        this.state.rosterTargetOffDays = data.rosterTargetOffDays;
        updated = true;
      }
      if (typeof data.rosterTargetMaxHours === 'number') {
        this.state.rosterTargetMaxHours = data.rosterTargetMaxHours;
        updated = true;
      }
      if (updated) {
        if (typeof localStorage !== 'undefined') {
          safeSetStorage(STORAGE_KEY, JSON.stringify(this.state));
        }
        this.listeners.forEach(cb => {
          try { cb(this.state); } catch (err) { console.error(err); }
        });
      }
      return updated;
    } catch (err) {
      console.warn('[StaffStore] syncPublicRoster failed:', err);
      return false;
    }
  }

  async syncWithBackend() {
    if (!isAuthenticated() || !getToken()) return;
    try {
      const [staffList, settings] = await Promise.all([
        listStaff().catch(() => null),
        getSettings().catch(() => null)
      ]);

      let updated = false;

      if (staffList && Array.isArray(staffList.staff) && staffList.staff.length > 0) {
        // The backend is the source of truth for the staff roster. Merge over the
        // local records so that a server row that omits workspace_id (or carries
        // it as NULL) does not silently blank a workspace that is already stored.
        const existingById = new Map(
          (this.state.employees || []).filter(e => e && e.id).map(e => [e.id, e])
        );
        this.state.employees = staffList.staff.map(remote => {
          const known = existingById.get(remote.id) || {};
          const merged = { ...known, ...remote };
          if ((remote.workspace_id === undefined || remote.workspace_id === null)
              && known.workspace_id !== undefined && known.workspace_id !== null) {
            merged.workspace_id = known.workspace_id;
          }
          return merged;
        });
        updated = true;
      }

      if (settings) {
        if (settings.rms_roster_data) {
          try {
            const rosterData = typeof settings.rms_roster_data === 'string'
              ? JSON.parse(settings.rms_roster_data)
              : settings.rms_roster_data;

            if (rosterData) {
              if (Array.isArray(rosterData.schedule)) {
                this.state.schedule = rosterData.schedule;
              }
              if (rosterData.rosterPublishStatus && typeof rosterData.rosterPublishStatus === 'object') {
                this.state.rosterPublishStatus = rosterData.rosterPublishStatus;
              }
                if (rosterData.clockedInStaff && typeof rosterData.clockedInStaff === 'object') {
                  this.state.clockedInStaff = rosterData.clockedInStaff;
                }
                if (Array.isArray(rosterData.completedShifts)) {
                  this.state.completedShifts = rosterData.completedShifts;
                }
                if (rosterData.rostersByWorkspace && typeof rosterData.rostersByWorkspace === 'object') {
                  this.state.rostersByWorkspace = rosterData.rostersByWorkspace;
                }
                if (rosterData.publishMetaByWorkspace && typeof rosterData.publishMetaByWorkspace === 'object') {
                  this.state.publishMetaByWorkspace = rosterData.publishMetaByWorkspace;
              updated = true;
            }
            if (rosterData.salaryCycleResetAt && typeof rosterData.salaryCycleResetAt === 'object') {
              this.state.salaryCycleResetAt = rosterData.salaryCycleResetAt;
              updated = true;
            }
            if (rosterData.employeeSalaryResetAt && typeof rosterData.employeeSalaryResetAt === 'object') {
              this.state.employeeSalaryResetAt = rosterData.employeeSalaryResetAt;
                }
                if (rosterData.salaryAdjustments && typeof rosterData.salaryAdjustments === 'object') {
                  this.state.salaryAdjustments = rosterData.salaryAdjustments;
                }
                if (rosterData.salaryCycleResetAt && typeof rosterData.salaryCycleResetAt === 'object') {
                  this.state.salaryCycleResetAt = rosterData.salaryCycleResetAt;
                }
                if (rosterData.employeeSalaryResetAt && typeof rosterData.employeeSalaryResetAt === 'object') {
                  this.state.employeeSalaryResetAt = rosterData.employeeSalaryResetAt;
                }
                this.deduplicateSchedule();
                updated = true;
              }
          } catch (e) {
            console.warn('[StaffStore] Error parsing rms_roster_data from backend settings:', e);
          }
        }

        if (settings.rms_roles_data) {
          try {
            const rolesData = typeof settings.rms_roles_data === 'string'
              ? JSON.parse(settings.rms_roles_data)
              : settings.rms_roles_data;
            if (rolesData) {
              if (Array.isArray(rolesData.roles)) this.state.roles = rolesData.roles;
              if (rolesData.rolePermissions) this.state.rolePermissions = rolesData.rolePermissions;
              if (rolesData.permissionsByWorkspace && typeof rolesData.permissionsByWorkspace === 'object') {
                this.state.permissionsByWorkspace = rolesData.permissionsByWorkspace;
              }
              if (rolesData.staffPermissionOverrides && typeof rolesData.staffPermissionOverrides === 'object') {
                this.state.staffPermissionOverrides = rolesData.staffPermissionOverrides;
              }
              updated = true;
            }
          } catch (e) {
            console.warn('[StaffStore] Error parsing rms_roles_data from backend settings:', e);
          }
        }
      }

      if (updated) {
        if (typeof localStorage !== 'undefined') {
          safeSetStorage(STORAGE_KEY, JSON.stringify(this.state));
        }
        this.listeners.forEach(cb => {
          try { cb(this.state); } catch (err) { console.error(err); }
        });
      }
    } catch (e) {
      console.warn('[StaffStore] syncWithBackend failed:', e);
    }
  }

  handleRealtimeUpdate(payload) {
    if (!payload) return;
    if (payload.reason === 'MANUAL_CLOCK_IN_OVERRIDE' && payload.staff_id) {
      if (!this.state.clockedInStaff) this.state.clockedInStaff = {};
      const todayStr = new Date().toISOString().slice(0, 10);
      const todayShifts = this.getScheduleForDate(todayStr).filter(s => s.employeeId === payload.staff_id);
      const shift = todayShifts[0] || null;
      this.clockIn(payload.staff_id, 'OVERRIDE', shift);
      if (this.state.clockedInStaff[payload.staff_id]) {
        this.state.clockedInStaff[payload.staff_id].manualOverride = true;
        this.state.clockedInStaff[payload.staff_id].overrideReason = payload.override_reason || 'Superadmin Manual Override';
        this.state.clockedInStaff[payload.staff_id].overrideBy = payload.override_by || 'Superadmin';
      }
      this._save();
      this._notify();
      return;
    }
    if (payload.action === 'deleted') {
      this.state.employees = this.state.employees.filter(e => e.id !== payload.id);
    } else {
      this.syncWithBackend(); // Re-sync the whole list to be safe
    }
    this._notifyLocally();
  }

  handleSettingsUpdate(payload) {
    if (!payload) return;
    let updated = false;
    if (payload.rms_roster_data) {
      try {
        const rosterData = typeof payload.rms_roster_data === 'string'
          ? JSON.parse(payload.rms_roster_data)
          : payload.rms_roster_data;
        if (rosterData) {
          if (Array.isArray(rosterData.schedule)) {
            this.state.schedule = rosterData.schedule;
            updated = true;
          }
          if (rosterData.rosterPublishStatus && typeof rosterData.rosterPublishStatus === 'object') {
            this.state.rosterPublishStatus = rosterData.rosterPublishStatus;
            updated = true;
          }
          if (typeof rosterData.rosterTargetOffDays === 'number') {
            this.state.rosterTargetOffDays = rosterData.rosterTargetOffDays;
            updated = true;
          }
          if (typeof rosterData.rosterTargetMaxHours === 'number') {
            this.state.rosterTargetMaxHours = rosterData.rosterTargetMaxHours;
            updated = true;
          }
            if (rosterData.clockedInStaff && typeof rosterData.clockedInStaff === 'object') {
              this.state.clockedInStaff = rosterData.clockedInStaff;
              updated = true;
            }
            if (Array.isArray(rosterData.completedShifts)) {
              this.state.completedShifts = rosterData.completedShifts;
              updated = true;
            }
            if (rosterData.rostersByWorkspace && typeof rosterData.rostersByWorkspace === 'object') {
              this.state.rostersByWorkspace = rosterData.rostersByWorkspace;
              updated = true;
            }
            if (rosterData.publishMetaByWorkspace && typeof rosterData.publishMetaByWorkspace === 'object') {
              this.state.publishMetaByWorkspace = rosterData.publishMetaByWorkspace;
              updated = true;
            }
            if (rosterData.salaryCycleResetAt && typeof rosterData.salaryCycleResetAt === 'object') {
              this.state.salaryCycleResetAt = rosterData.salaryCycleResetAt;
              updated = true;
            }
            if (rosterData.employeeSalaryResetAt && typeof rosterData.employeeSalaryResetAt === 'object') {
              this.state.employeeSalaryResetAt = rosterData.employeeSalaryResetAt;
              updated = true;
            }
          }
        } catch (err) {
          console.warn('[StaffStore] Error parsing real-time roster update:', err);
      }
    }
    if (payload.rms_roles_data) {
      try {
        const rolesData = typeof payload.rms_roles_data === 'string'
          ? JSON.parse(payload.rms_roles_data)
          : payload.rms_roles_data;
        if (rolesData) {
          if (Array.isArray(rolesData.roles)) this.state.roles = rolesData.roles;
          if (rolesData.rolePermissions) this.state.rolePermissions = rolesData.rolePermissions;
          if (rolesData.permissionsByWorkspace && typeof rolesData.permissionsByWorkspace === 'object') {
            this.state.permissionsByWorkspace = rolesData.permissionsByWorkspace;
          }
          if (rolesData.staffPermissionOverrides && typeof rolesData.staffPermissionOverrides === 'object') {
            this.state.staffPermissionOverrides = rolesData.staffPermissionOverrides;
          }
          updated = true;
        }
      } catch (err) {
        console.warn('[StaffStore] Error parsing real-time roles update:', err);
      }
    }
    if (updated) {
      this._notifyLocally();
    }
  }

  handleRosterUpdate(payload) {
    if (payload && Array.isArray(payload.schedule)) {
      this.state.schedule = payload.schedule;
      if (payload.rosterPublishStatus) {
        this.state.rosterPublishStatus = payload.rosterPublishStatus;
      }
      this._notifyLocally();
    } else {
      this.syncWithBackend();
    }
  }

  _notifyLocally() {
    this._save(this.state, false);
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
  }

  _load() {
    const initial = {
      // Start empty — the backend roster replaces this on the first sync. Any
      // cached copy that survived a reload wins below and is refreshed from the
      // server by syncWithBackend().
      employees: [],
      roles: JSON.parse(JSON.stringify(SEED_ROLES)),
      schedule: [],
        rolePermissions: JSON.parse(JSON.stringify(SEED_PERMISSIONS)),
        rosterPublishStatus: {},
        rosterTargetOffDays: 2,
        rosterTargetMaxHours: 40,
        clockedInStaff: {},
        completedShifts: [],
        permissionsByWorkspace: {
          '': JSON.parse(JSON.stringify(SEED_PERMISSIONS)),
          'RESTAURANT': JSON.parse(JSON.stringify(SEED_PERMISSIONS)),
          'BAR_GRILL': JSON.parse(JSON.stringify(SEED_PERMISSIONS))
        },
        rostersByWorkspace: {},
        publishMetaByWorkspace: {},
        staffPermissionOverrides: {},
        salaryCycleResetAt: {},
        employeeSalaryResetAt: {},
      };
      if (typeof localStorage === 'undefined') {
      return initial;
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (data && data !== 'undefined' && data !== 'null') {
        const parsed = JSON.parse(data);
        if (parsed && Array.isArray(parsed.employees) && Array.isArray(parsed.roles)) {
          return {
            employees: parsed.employees,
            roles: parsed.roles,
            schedule: Array.isArray(parsed.schedule) ? parsed.schedule : [],
            rolePermissions: (parsed.rolePermissions && typeof parsed.rolePermissions === 'object') ? parsed.rolePermissions : initial.rolePermissions,
            rosterPublishStatus: (parsed.rosterPublishStatus && typeof parsed.rosterPublishStatus === 'object') ? parsed.rosterPublishStatus : initial.rosterPublishStatus,
              rosterTargetOffDays: (typeof parsed.rosterTargetOffDays === 'number') ? parsed.rosterTargetOffDays : initial.rosterTargetOffDays,
              rosterTargetMaxHours: (typeof parsed.rosterTargetMaxHours === 'number') ? parsed.rosterTargetMaxHours : initial.rosterTargetMaxHours,
              clockedInStaff: (parsed.clockedInStaff && typeof parsed.clockedInStaff === 'object') ? parsed.clockedInStaff : initial.clockedInStaff,
              completedShifts: Array.isArray(parsed.completedShifts) ? parsed.completedShifts : initial.completedShifts,
              permissionsByWorkspace: (parsed.permissionsByWorkspace && typeof parsed.permissionsByWorkspace === 'object') ? parsed.permissionsByWorkspace : initial.permissionsByWorkspace,
              rostersByWorkspace: (parsed.rostersByWorkspace && typeof parsed.rostersByWorkspace === 'object') ? parsed.rostersByWorkspace : initial.rostersByWorkspace,
              publishMetaByWorkspace: (parsed.publishMetaByWorkspace && typeof parsed.publishMetaByWorkspace === 'object') ? parsed.publishMetaByWorkspace : initial.publishMetaByWorkspace,
              staffPermissionOverrides: (parsed.staffPermissionOverrides && typeof parsed.staffPermissionOverrides === 'object') ? parsed.staffPermissionOverrides : {},
              salaryCycleResetAt: (parsed.salaryCycleResetAt && typeof parsed.salaryCycleResetAt === 'object') ? parsed.salaryCycleResetAt : {},
              employeeSalaryResetAt: (parsed.employeeSalaryResetAt && typeof parsed.employeeSalaryResetAt === 'object') ? parsed.employeeSalaryResetAt : {},
            };
          }
        }
    } catch (e) {
      console.warn('[StaffStore] Corrupted staff state detected, resetting to seed defaults:', e);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    this._save(initial, false);
    return initial;
  }

  _save(state = this.state, syncBackend = true) {
    try {
      if (typeof localStorage !== 'undefined') {
        safeSetStorage(STORAGE_KEY, JSON.stringify(state));
      }
      if (syncBackend) {
        this._syncMetadataToBackend(state);
      }
    } catch (e) {
      console.error('[StaffStore] Error saving staff store', e);
    }
  }

  async _syncMetadataToBackend(state) {
    if (!isAuthenticated() || !getToken()) return;
    try {
      const safeState = state || this.state || {};
      await updateSettings({
        rms_roster_data: JSON.stringify({
          schedule: safeState.schedule ?? [],
          rosterPublishStatus: safeState.rosterPublishStatus ?? {},
          rosterTargetOffDays: safeState.rosterTargetOffDays !== undefined ? safeState.rosterTargetOffDays : 2,
          rosterTargetMaxHours: safeState.rosterTargetMaxHours !== undefined ? safeState.rosterTargetMaxHours : 40,
          clockedInStaff: safeState.clockedInStaff ?? {},
          completedShifts: safeState.completedShifts ?? [],
          rostersByWorkspace: safeState.rostersByWorkspace ?? {},
          publishMetaByWorkspace: safeState.publishMetaByWorkspace ?? {},
          salaryAdjustments: safeState.salaryAdjustments ?? {},
          salaryCycleResetAt: safeState.salaryCycleResetAt ?? {},
          employeeSalaryResetAt: safeState.employeeSalaryResetAt ?? {}
        }),
        rms_roles_data: JSON.stringify({
          roles: safeState.roles ?? [],
          rolePermissions: safeState.rolePermissions ?? {},
          permissionsByWorkspace: safeState.permissionsByWorkspace ?? {},
          staffPermissionOverrides: safeState.staffPermissionOverrides ?? {}
        })
      });
    } catch (err) {
      console.warn('[StaffStore] Failed to save roster and roles data to backend settings:', err);
    }
  }

  _notify() {
    this._save(this.state);
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState() {
    return this.state;
  }

  /* ── Employees ────────────────────────────────────────────────────────── */

  getEmployees() {
    return [...this.state.employees];
  }

  getActiveEmployees() {
    return this.state.employees.filter(e => !e.status || e.status === 'active');
  }

  getEmployeeById(id) {
    return this.state.employees.find(e => e.id === id) || null;
  }

  /**
   * True when the staff member was marked Cash Handler / Z-Report Manager in the
   * Staff Directory AND that designation applies to the given workspace
   * (defaults to the active one). A Restaurant cash handler is not a cash handler
   * in Bar & Grill; staff with no workspace or 'GLOBAL' apply everywhere.
   */
  isCashHandler(id, workspaceId = getWorkspaceId()) {
    const emp = this.getEmployeeById(id);
    if (!emp?.is_cash_manager) return false;
    const ws = emp.workspace_id;
    if (!ws || ws === 'GLOBAL' || !workspaceId) return true;
    return ws === workspaceId;
  }

  getEmployeeByPin(pin) {
    return this.state.employees.find(e => e.pin === pin) || null;
  }

  addEmployee(data) {
    const emp = {
      id: generateId('emp'),
      name: data.name || 'New Employee',
      role: data.role || 'WAITER',
      pin: data.pin || String(Math.floor(1000 + Math.random() * 9000)),
      payType: data.payType || 'Hourly',
      payRate: Number(data.payRate) || Number(data.hourlyWage) || 14.50,
      hourlyWage: Number(data.payRate) || Number(data.hourlyWage) || 14.50,
      dateOfBirth: data.dateOfBirth || '',
      email: data.email || '',
      phone: data.phone || '',
      emergencyContactName: data.emergencyContactName || '',
      emergencyContactPhone: data.emergencyContactPhone || '',
      address: data.address || '',
      startDate: data.startDate || toISODate(new Date()),
      status: 'active',
      avatar: null,
    };
    
    // Attempt backend sync.
    // The server is the authority on staff rules (a PIN already owned by
    // another staff member is refused), so a rejection must undo the local
    // record and tell the manager why — otherwise the roster would show a
    // staff member the database never accepted.
    createStaff(emp).then(res => {
      emp.id = res.id;
      this._notify();
    }).catch(e => {
      console.warn('Failed to save staff to backend:', e);
      this.state.employees = this.state.employees.filter(x => x !== emp);
      this._notify();
      showToast(e?.message || 'Could not save the new staff member.', 'error');
    });

    this.state.employees.push(emp);
    this._notify();

    try {
      auditLogStore.logMutation({
        action: 'CREATE',
        module: 'DIRECTORY',
        target: { id: emp.id, name: emp.name, entityType: 'EMPLOYEE' },
        details: `Created new employee profile '${emp.name}' (Role: ${emp.role}, Rate: ${emp.hourlyWage}/hr)`
      });
    } catch (_) {}

    return emp;
  }

  /**
   * Optimistically applies an edit, then persists it to the backend.
   *
   * workspace_id is always included in the request — including when it is being
   * cleared to "Global" (empty string). Go models it as *string precisely so an
   * explicit empty value is distinguishable from "field omitted"; omitting it
   * would make the assignment impossible to clear.
   */
  updateEmployee(id, updates) {
    const idx = this.state.employees.findIndex(e => e.id === id);
    if (idx === -1) return null;
    const oldEmp = { ...this.state.employees[idx] };
    this.state.employees[idx] = { ...this.state.employees[idx], ...updates };
    this._notify();

    const payload = { ...updates };
    if (payload.workspace_id === undefined || payload.workspace_id === null) {
      // Preserve whatever the record currently holds so the column is never
      // dropped from the payload.
      payload.workspace_id = this.state.employees[idx].workspace_id || '';
    }

    updateStaff(id, payload).catch(e => {
      console.warn('Failed to update staff to backend:', e);
      // Surface the server's reason (e.g. "Password unavailable: ... already
      // uses this password") instead of a generic failure, then roll the
      // optimistic local change back so the UI cannot claim a value the DB
      // does not hold.
      showToast(e?.message || `Could not save changes for ${oldEmp.name}. Reverting.`, 'error');
      const back = this.state.employees.findIndex(e => e.id === id);
      if (back !== -1) {
        this.state.employees[back] = oldEmp;
        this._notifyLocally();
      }
    });

    try {
      const changedKeys = Object.keys(updates).filter(k => oldEmp[k] !== updates[k]);
      let diffDetails = `Updated employee '${oldEmp.name}'`;
      if (updates.hourlyWage && updates.hourlyWage !== oldEmp.hourlyWage) {
        diffDetails = `Updated hourly rate from ${oldEmp.hourlyWage}/hr to ${updates.hourlyWage}/hr`;
      } else if (updates.role && updates.role !== oldEmp.role) {
        diffDetails = `Changed role from ${oldEmp.role} to ${updates.role}`;
      } else if (changedKeys.length > 0) {
        diffDetails = `Updated fields: ${changedKeys.join(', ')}`;
      }

      auditLogStore.logMutation({
        action: 'UPDATE',
        module: 'DIRECTORY',
        target: { id, name: oldEmp.name, entityType: 'EMPLOYEE' },
        details: diffDetails
      });
    } catch (_) {}

    return this.state.employees[idx];
  }

  deleteEmployee(id) {
    const targetEmp = this.getEmployeeById(id);
    this.state.employees = this.state.employees.filter(e => e.id !== id);
    this._notify();

    deleteStaff(id).catch(e => console.warn('Failed to delete staff from backend:', e));

    try {
      auditLogStore.logMutation({
        action: 'DELETE',
        module: 'DIRECTORY',
        target: { id, name: targetEmp ? targetEmp.name : id, entityType: 'EMPLOYEE' },
        details: `Deleted employee profile '${targetEmp ? targetEmp.name : id}'`
      });
    } catch (_) {}
  }

  toggleEmployeeStatus(id) {
    const emp = this.getEmployeeById(id);
    if (!emp) return null;
    const nextStatus = emp.status === 'active' ? 'inactive' : 'active';
    return this.updateEmployee(id, { status: nextStatus });
  }

  /* ── Roles ────────────────────────────────────────────────────────────── */

  getRoles() {
    return [...this.state.roles];
  }

  getRoleByName(name) {
    return this.state.roles.find(r => r.name === name) || null;
  }

  addRole(data) {
    const role = {
      id: generateId('role'),
      name: data.name || 'NEW_ROLE',
      label: data.label || data.name || 'New Role',
      color: data.color || '#9e8f78',
      hourlyWage: Number(data.hourlyWage) || 14.50,
    };
    this.state.roles.push(role);
    this._notify();
    return role;
  }

  updateRole(id, updates) {
    const idx = this.state.roles.findIndex(r => r.id === id);
    if (idx === -1) return null;
    this.state.roles[idx] = { ...this.state.roles[idx], ...updates };
    this._notify();
    return this.state.roles[idx];
  }

  setRosterTargetOffDays(val) {
    this.state.rosterTargetOffDays = val;
    this._notify();
  }

  setRosterTargetMaxHours(val) {
    const num = Number(val);
    this.state.rosterTargetMaxHours = isNaN(num) ? 40 : Math.max(1, Math.min(168, num));
    this._notify();
  }

  /* ── Schedule / Roster ────────────────────────────────────────────────── */

  _getScheduleArray(workspaceId = null) {
    const ws = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    if (!this.state.rostersByWorkspace) this.state.rostersByWorkspace = {};
    if (!this.state.rostersByWorkspace[ws]) {
      // Migrate from flat schedule if available
      this.state.rostersByWorkspace[ws] = (this.state.schedule || []).filter(s => (s.workspace_id || '') === ws);
    }
    return this.state.rostersByWorkspace[ws];
  }

  _getAllSchedulesFlat() {
    const flat = [];
    if (this.state.rostersByWorkspace) {
      for (const key in this.state.rostersByWorkspace) {
        flat.push(...(this.state.rostersByWorkspace[key] || []));
      }
    }
    return flat;
  }

  /**
   * Cleans any duplicate shifts with identical employeeId, date, and start/end time.
   */
  deduplicateSchedule() {
    const seen = new Set();
    const clean = [];
    (this.state.schedule || []).forEach(s => {
      if (!s || !s.employeeId || !s.date) return;
      const key = `${s.employeeId}_${s.date}_${s.startTime}_${s.endTime}`;
      if (!seen.has(key)) {
        seen.add(key);
        clean.push(s);
      }
    });
    this.state.schedule = clean;

    if (this.state.rostersByWorkspace) {
      for (const wsKey in this.state.rostersByWorkspace) {
        const wsSeen = new Set();
        this.state.rostersByWorkspace[wsKey] = (this.state.rostersByWorkspace[wsKey] || []).filter(s => {
          if (!s || !s.employeeId || !s.date) return false;
          const key = `${s.employeeId}_${s.date}_${s.startTime}_${s.endTime}`;
          if (wsSeen.has(key)) return false;
          wsSeen.add(key);
          return true;
        });
      }
    }
  }

  getSchedule(workspaceId = null) {
    if (workspaceId === '') return this._getAllSchedulesFlat();
    return [...this._getScheduleArray(workspaceId)];
  }

  getScheduleForDate(dateStr, workspaceId = null) {
    const arr = workspaceId === '' ? this._getAllSchedulesFlat() : this._getScheduleArray(workspaceId);
    return arr.filter(s => s.date === dateStr);
  }

  getScheduleForEmployee(employeeId, workspaceId = null) {
    const arr = workspaceId === '' ? this._getAllSchedulesFlat() : this._getScheduleArray(workspaceId);
    return arr.filter(s => s.employeeId === employeeId);
  }

  getScheduleForWeek(startDate, workspaceId = null) {
    const start = new Date(startDate + 'T00:00:00');
    const end = addDays(start, 6);
    const startStr = toISODate(start);
    const endStr = toISODate(end);
    const arr = workspaceId === '' ? this._getAllSchedulesFlat() : this._getScheduleArray(workspaceId);
    return arr.filter(s => s.date >= startStr && s.date <= endStr);
  }

  addShift(shift) {
    let derivedShiftBlock = shift.shiftBlock || 'full';
    let derivedShiftLabel = shift.shiftLabel || 'Full Day';
    if (shift.startTime) {
      const startHour = parseInt((shift.startTime || '00:00').split(':')[0], 10) || 0;
      if (startHour < 14) { derivedShiftBlock = 'morning'; derivedShiftLabel = 'Morning Shift'; }
      else if (startHour >= 16) { derivedShiftBlock = 'night'; derivedShiftLabel = 'Night Shift'; }
      else { derivedShiftBlock = 'afternoon'; derivedShiftLabel = 'Afternoon Shift'; }
    }

    const newShift = {
      id: generateId('shift'),
      employeeId: shift.employeeId,
      employeeName: shift.employeeName || '',
      role: shift.role || '',
      workspace_id: shift.workspace_id || '',
      date: shift.date,
      dayOfWeek: shift.dayOfWeek || getWeekday(new Date(shift.date + 'T00:00:00')),
      shiftBlock: derivedShiftBlock,
      shiftLabel: derivedShiftLabel,
      startTime: shift.startTime || '08:00',
      endTime: shift.endTime || '17:00',
      hours: Number(shift.hours) || 8,
      status: 'scheduled',
      isOverride: !!shift.isOverride,
      overrideReason: shift.overrideReason || '',
    };
    this._getScheduleArray(newShift.workspace_id).push(newShift);
    if (newShift.employeeId && !this.isClockedIn(newShift.employeeId)) {
      this.resetEmployeeSalaryCycle(newShift.employeeId, false);
    }
    this.state.schedule = this._getAllSchedulesFlat(); // Keep flat array in sync
    this._notify();

    try {
      auditLogStore.logMutation({
        action: 'CREATE',
        module: 'ROSTER',
        target: { id: newShift.id, name: newShift.employeeName, entityType: 'SHIFT' },
        details: `Scheduled ${newShift.shiftLabel} shift on ${newShift.date} (${newShift.startTime}-${newShift.endTime}) for ${newShift.employeeName}`
      });
    } catch (_) {}

    return newShift;
  }

  removeShift(shiftId) {
    let targetShift = null;
    if (this.state.rostersByWorkspace) {
      for (const wsKey in this.state.rostersByWorkspace) {
        const arr = this.state.rostersByWorkspace[wsKey];
        const idx = arr.findIndex(s => s.id === shiftId);
        if (idx !== -1) {
          targetShift = arr[idx];
          arr.splice(idx, 1);
          break;
        }
      }
    }
    this.state.schedule = this.state.schedule.filter(s => s.id !== shiftId);
    this._save();
    this._notify();

    try {
      auditLogStore.logMutation({
        action: 'DELETE',
        module: 'ROSTER',
        target: { id: shiftId, name: targetShift ? targetShift.employeeName : 'Shift', entityType: 'SHIFT' },
        details: `Removed scheduled shift on ${targetShift ? targetShift.date : ''} for ${targetShift ? targetShift.employeeName : 'Staff'}`
      });
    } catch (_) {}

    const empId = targetShift ? (targetShift.employeeId || targetShift.staff_id) : null;
    const isSuperAdmin = getRole() === Roles.SUPERADMIN;

    if (empId && isSuperAdmin) {
      // 1. Clock out in local staff store if clocked in
      if (this.isClockedIn(empId)) {
        this.clockOut(empId);
        this._save();
      }

      // 2. Broadcast FORCE_LOGOUT and USER_CLOCKED_OUT across WebSocket to kick remote sessions
      try {
        ws.send({
          type: 'FORCE_LOGOUT',
          payload: {
            user_id: empId,
            reason: 'Your shift was removed by Superadmin. You have been logged out.'
          }
        });
        ws.send({
          type: 'USER_CLOCKED_OUT',
          payload: { user_id: empId }
        });
      } catch (_) {}

      // 3. Close open shift on backend as well
      const token = getToken();
      if (token) {
        fetch('/api/v1/time/clock-out', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({ user_id: empId, force: true })
        }).catch(() => {});
      }

      // 4. If current device is logged in as this staff member, kick out immediately
      const currentUser = getCurrentUser();
      const currentId = currentUser?.id || currentUser?.sub || currentUser?.user_id;
      if (currentId === empId) {
        clearSession();
        if (typeof window !== 'undefined' && window.posStore && typeof window.posStore.clearServer === 'function') {
          window.posStore.clearServer();
        }
        if (typeof window !== 'undefined') {
          window.location.hash = '#/login';
          window.location.reload();
        }
      }
    }
  }

  /**
   * Update shift properties (e.g. times, staff, role, shiftBlock).
   */
  updateShift(shiftId, updates) {
    let shift = null;
    let wsArray = null;
    if (this.state.rostersByWorkspace) {
      for (const wsKey in this.state.rostersByWorkspace) {
        const found = this.state.rostersByWorkspace[wsKey].find(s => s.id === shiftId);
        if (found) {
          shift = found;
          wsArray = this.state.rostersByWorkspace[wsKey];
          break;
        }
      }
    }
    if (!shift) {
      shift = this.state.schedule.find(s => s.id === shiftId);
    }
    if (!shift) return null;
    
    if (updates.startTime && updates.endTime) {
      updates.hours = calculateShiftHours(updates.startTime, updates.endTime);
      
      const startHour = parseInt(updates.startTime.split(':')[0], 10) || 0;
      if (startHour < 14) { 
        updates.shiftBlock = 'morning'; 
        updates.shiftLabel = 'Morning Shift'; 
      } else if (startHour >= 16) { 
        updates.shiftBlock = 'night'; 
        updates.shiftLabel = 'Night Shift'; 
      } else { 
        updates.shiftBlock = 'afternoon'; 
        updates.shiftLabel = 'Afternoon Shift'; 
      }
    }
    if (updates.employeeId) {
      const emp = this.getEmployeeById(updates.employeeId);
      if (emp) {
        updates.employeeName = emp.name;
        updates.role = emp.role;
      }
    }

    Object.assign(shift, updates);
    
    // Also keep the flat array in sync
    const flatShift = this.state.schedule.find(s => s.id === shiftId);
    if (flatShift) Object.assign(flatShift, updates);
    
    this._notify();

    try {
      auditLogStore.logMutation({
        action: 'UPDATE',
        module: 'ROSTER',
        target: { id: shiftId, name: shift.employeeName || 'Staff', entityType: 'SHIFT' },
        details: `Updated shift block on ${shift.date} (${shift.shiftLabel} ${shift.startTime}-${shift.endTime}, ${shift.hours}h)`
      });
    } catch (_) {}

    return shift;
  }

  /**
   * Cycle a shift between standard shift blocks (Morning -> Afternoon -> Night).
   */
  cycleShift(shiftId, availableBlocks = DEFAULT_SHIFT_CONFIGS) {
    let shift = null;
    if (this.state.rostersByWorkspace) {
      for (const wsKey in this.state.rostersByWorkspace) {
        shift = this.state.rostersByWorkspace[wsKey].find(s => s.id === shiftId);
        if (shift) break;
      }
    }
    if (!shift) shift = this.state.schedule.find(s => s.id === shiftId);
    if (!shift) return null;

    const blocks = availableBlocks.filter(b => b.enabled !== false);
    const currentIndex = blocks.findIndex(b => b.id === shift.shiftBlock);
    const nextBlock = blocks[(currentIndex + 1) % blocks.length];

    if (nextBlock) {
      return this.updateShift(shiftId, {
        shiftBlock: nextBlock.id,
        shiftLabel: nextBlock.label,
        startTime: nextBlock.startTime || nextBlock.start || '08:00',
        endTime: nextBlock.endTime || nextBlock.end || '16:00',
      });
    }
    return shift;
  }

  /* ── Roster Publishing Workflow ────────────────────────────────────────── */

  publishRoster({ managerId, managerName, workspaceId } = {}) {
    if (!this.state.publishMetaByWorkspace) this.state.publishMetaByWorkspace = {};
    const wsKey = workspaceId !== undefined ? workspaceId : (getWorkspaceId() || '');
    
    this.state.publishMetaByWorkspace[wsKey] = {
      status: 'PUBLISHED',
      publishedAt: new Date().toISOString(),
      publishedBy: managerName || 'Superadmin Root',
      publishedById: managerId || 'emp_004',
    };
    
    // Legacy sync
    this.state.rosterPublishStatus[wsKey] = this.state.publishMetaByWorkspace[wsKey];
    this._notify();

    const activeWs = workspaceId || '';
    const scheduledEmpIds = new Set(
      this.state.schedule
        .filter(s => {
          const shiftWs = s.workspace_id || '';
          if (activeWs) return shiftWs === activeWs || shiftWs === '';
          return true;
        })
        .map(s => s.employeeId)
    );

    const employeesToNotify = this.getActiveEmployees().filter(e => {
      const eWs = e.workspace_id || '';
      return scheduledEmpIds.has(e.id) && (activeWs === '' || eWs === activeWs || eWs === '');
    });

    try {
      employeesToNotify.forEach(emp => {
        try {
          ws.send({
            type: 'SYSTEM_NOTIFICATION',
            payload: {
              id: `roster_pub_${Date.now()}_${emp.id}`,
              type: 'roster',
              message: `New roster published. Check your schedule.`,
              targetId: emp.id,
              severity: 'INFO',
              created_at: new Date().toISOString()
            }
          });
        } catch (e) {}
      });

      auditLogStore.logMutation({
        action: 'PUBLISH',
        module: 'ROSTER',
        target: { id: 'roster_schedule', name: 'Weekly Staff Roster', entityType: 'SHIFT' },
        details: `Published official weekly roster schedule for ${wsKey === 'global' ? 'all workspaces' : wsKey}`
      });
    } catch (_) {}

    return this.state.rosterPublishStatus[wsKey];
  }

  unpublishRoster(workspaceId = null) {
    if (!this.state.publishMetaByWorkspace) this.state.publishMetaByWorkspace = {};
    const wsKey = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    
    this.state.publishMetaByWorkspace[wsKey] = {
      status: 'DRAFT',
      publishedAt: null,
      publishedBy: null,
      publishedById: null,
    };
    
    // Legacy sync
    if (!this.state.rosterPublishStatus) this.state.rosterPublishStatus = {};
    this.state.rosterPublishStatus[wsKey] = this.state.publishMetaByWorkspace[wsKey];
    this._notify();

    try {
      auditLogStore.logMutation({
        action: 'REVERT',
        module: 'ROSTER',
        target: { id: 'roster_schedule', name: 'Weekly Staff Roster', entityType: 'SHIFT' },
        details: `Reverted roster schedule for ${wsKey === 'global' ? 'all workspaces' : wsKey} from Published to Draft state`
      });
    } catch (_) {}
  }

  getRosterPublishStatus(workspaceId = null) {
    if (!this.state.publishMetaByWorkspace) this.state.publishMetaByWorkspace = {};
    const wsKey = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    
    let status = this.state.publishMetaByWorkspace[wsKey];
    if (!status && this.state.rosterPublishStatus) {
       status = this.state.rosterPublishStatus[wsKey];
    }

    return status || {
      status: 'DRAFT',
      publishedAt: null,
      publishedBy: null,
      publishedById: null,
    };
  }

  /**
   * Move a shift to a new date.
   * Checks for double-booking: same employee, same shift block on target date.
   * @returns {{ success: boolean, reason?: string }}
   */
  moveShift(shiftId, newDate) {
    let shift = null;
    let wsArray = null;
    if (this.state.rostersByWorkspace) {
      for (const wsKey in this.state.rostersByWorkspace) {
        const found = this.state.rostersByWorkspace[wsKey].find(s => s.id === shiftId);
        if (found) {
          shift = found;
          wsArray = this.state.rostersByWorkspace[wsKey];
          break;
        }
      }
    }
    if (!shift) shift = this.state.schedule.find(s => s.id === shiftId);
    if (!shift) return { success: false, reason: 'Shift not found.' };
    if (shift.date === newDate) return { success: true }; // no-op

    // Check for double-booking
    const conflict = (wsArray || this.state.schedule).find(s =>
      s.id !== shiftId &&
      s.employeeId === shift.employeeId &&
      s.date === newDate &&
      s.shiftBlock === shift.shiftBlock
    );
    if (conflict) {
      return {
        success: false,
        reason: `${shift.employeeName} already has a ${shift.shiftLabel} shift on ${newDate}.`,
      };
    }

    // Check total hours cap
    const maxHoursCap = (typeof this.state.rosterTargetMaxHours === 'number' && this.state.rosterTargetMaxHours > 0) ? this.state.rosterTargetMaxHours : 40;
    const targetDay = new Date(newDate + 'T00:00:00');
    const weekStart = new Date(targetDay);
    weekStart.setDate(targetDay.getDate() - targetDay.getDay() + 1);
    weekStart.setHours(0, 0, 0, 0);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6);
    weekEnd.setHours(23, 59, 59, 999);
    const ws = weekStart.toISOString().slice(0, 10);
    const we = weekEnd.toISOString().slice(0, 10);

    const existingHours = (wsArray || this.state.schedule)
      .filter(s => s.employeeId === shift.employeeId && s.id !== shiftId && s.date >= ws && s.date <= we)
      .reduce((sum, s) => sum + (s.hours || 0), 0);

    if (existingHours + shift.hours > maxHoursCap) {
      return {
        success: false,
        reason: `${shift.employeeName} would exceed ${maxHoursCap}h/week (${existingHours + shift.hours}h).`,
      };
    }

    // Record move in history (before applying)
    this._moveHistory.push({
      shiftId,
      oldDate: shift.date,
      oldDayOfWeek: shift.dayOfWeek,
      newDate,
      employeeName: shift.employeeName,
      shiftLabel: shift.shiftLabel,
    });
    if (this._moveHistory.length > MAX_MOVE_HISTORY) {
      this._moveHistory.shift();
    }

    // Move the shift
    shift.date = newDate;
    shift.dayOfWeek = getWeekday(new Date(newDate + 'T00:00:00'));
    this._notify();
    return { success: true };
  }

  /**
   * Undo the last moveShift() call.
   * @returns {{ success: boolean, reason?: string, move?: object }}
   */
  undoMove() {
    if (this._moveHistory.length === 0) {
      return { success: false, reason: 'No moves to undo.' };
    }

    const move = this._moveHistory.pop();
    let shift = null;
    let wsArray = null;
    if (this.state.rostersByWorkspace) {
      for (const wsKey in this.state.rostersByWorkspace) {
        const found = this.state.rostersByWorkspace[wsKey].find(s => s.id === move.shiftId);
        if (found) {
          shift = found;
          wsArray = this.state.rostersByWorkspace[wsKey];
          break;
        }
      }
    }
    if (!shift) shift = this.state.schedule.find(s => s.id === move.shiftId);

    if (!shift) {
      return { success: false, reason: 'Original shift no longer exists.' };
    }

    // Check if reverting would cause a conflict
    const conflict = (wsArray || this.state.schedule).find(s =>
      s.id !== move.shiftId &&
      s.employeeId === shift.employeeId &&
      s.date === move.oldDate &&
      s.shiftBlock === shift.shiftBlock
    );
    if (conflict) {
      return {
        success: false,
        reason: `Cannot undo: ${shift.employeeName} already has a ${shift.shiftLabel} shift on ${move.oldDate}.`,
      };
    }

    // Check weekly hours cap on revert
    const maxHoursCap = (typeof this.state.rosterTargetMaxHours === 'number' && this.state.rosterTargetMaxHours > 0) ? this.state.rosterTargetMaxHours : 40;
    const targetDay = new Date(move.oldDate + 'T00:00:00');
    const weekStart = new Date(targetDay);
    weekStart.setDate(targetDay.getDate() - targetDay.getDay() + 1);
    weekStart.setHours(0, 0, 0, 0);
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekStart.getDate() + 6);
    weekEnd.setHours(23, 59, 59, 999);
    const ws = weekStart.toISOString().slice(0, 10);
    const we = weekEnd.toISOString().slice(0, 10);

    const existingHours = (wsArray || this.state.schedule)
      .filter(s => s.employeeId === shift.employeeId && s.id !== move.shiftId && s.date >= ws && s.date <= we)
      .reduce((sum, s) => sum + (s.hours || 0), 0);

    if (existingHours + shift.hours > maxHoursCap) {
      return {
        success: false,
        reason: `Cannot undo: ${shift.employeeName} would exceed ${maxHoursCap}h/week on revert.`,
      };
    }

    // Restore the shift
    shift.date = move.oldDate;
    shift.dayOfWeek = move.oldDayOfWeek;
    this._notify();
    return { success: true, move };
  }

  /**
   * Check if there are any moves to undo.
   */
  hasUndoHistory() {
    return this._moveHistory.length > 0;
  }

  updateShiftStatus(shiftId, status) {
    let shift = null;
    if (this.state.rostersByWorkspace) {
      for (const wsKey in this.state.rostersByWorkspace) {
        shift = this.state.rostersByWorkspace[wsKey].find(s => s.id === shiftId);
        if (shift) break;
      }
    }
    if (!shift) shift = this.state.schedule.find(s => s.id === shiftId);
    if (!shift) return null;
    shift.status = status;
    this._notify();
    return shift;
  }

  /**
   * Replace the entire schedule with a newly generated one.
   */
  setSchedule(newSchedule, workspaceId = null) {
    const ws = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    if (!this.state.rostersByWorkspace) this.state.rostersByWorkspace = {};
    if (ws) {
      this.state.rostersByWorkspace[ws] = newSchedule || [];
    } else {
      this.state.rostersByWorkspace = { '': newSchedule || [] };
    }
    this.resetSalaryCycle(ws, false);
    if (true) {
    }
    this.state.schedule = this._getAllSchedulesFlat();
    this.deduplicateSchedule();
    this._notify();
  }

  clearSchedule(workspaceId = null) {
    const ws = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    if (!this.state.rostersByWorkspace) this.state.rostersByWorkspace = {};
    if (ws) {
      this.state.rostersByWorkspace[ws] = [];
      this.state.schedule = (this.state.schedule || []).filter(s => (s.workspace_id || '') !== ws);
    } else {
      this.state.rostersByWorkspace = {};
      this.state.schedule = [];
    }
    this.state.schedule = this._getAllSchedulesFlat();
    this._notify();
  }

  /* ── Clock-In & Shift Lifecycle ────────────────────────────────────────── */

  /**
   * Validates whether an employee can clock in right now using their 4-digit PIN.
   *
   * @param {string} pin
   * @param {string|Date} currentTime
   * @returns {{ allowed: boolean, reason: string, employee?: object, shift?: object }}
   */
  validateClockIn(pin, currentTime = getVenueDate()) {
    const employee = this.getEmployeeByPin(pin);
    if (!employee) {
      // PIN not found in local store — never resolve a name locally.
      // Let the backend authenticate (local store may be stale after a
      // PIN change on another device). The backend is the source of truth.
      return { allowed: true, employee: null, requiresBackendAuth: true, shift: null };
    }
    return this.validateClockInByEmployeeId(employee.id, currentTime);
  }

  /**
   * Validates whether an employee can clock in right now (by employee ID, e.g. from fingerprint scan).
   *
   * @param {string} employeeId  The employee ID
   * @param {string|Date} currentTime Current time
   * @returns {{ allowed: boolean, reason: string, employee?: object, shift?: object }}
   */
  validateClockInByEmployeeId(employeeId, currentTime = new Date()) {
    const employee = this.getEmployeeById(employeeId) || (employeeId === 'emp_004' ? {
      id: 'emp_004',
      name: 'Superadmin Root',
      role: 'SUPERADMIN',
      pin: '0000',
      status: 'active'
    } : null);

    if (!employee) {
      return { allowed: false, reason: 'Employee record not found.' };
    }

    if (employee.status !== 'active') {
      return { allowed: false, reason: `${employee.name}'s account is inactive.`, employee };
    }

    // Superadmin and Administrator bypass — always allowed to log in and clock in whether they have a shift scheduled or not
    const roleUpper = String(employee.role || '').toUpperCase();
    const isSuperAdmin = roleUpper === 'SUPERADMIN' ||
      roleUpper === 'ADMIN' ||
      roleUpper === 'ADMINISTRATOR' ||
      employee.id === 'emp_004' ||
      (employee.name && employee.name.toLowerCase().includes('superadmin'));

    if (isSuperAdmin) {
      return {
        allowed: true,
        reason: `${employee.name} has full system access privileges — no shift schedule required.`,
        employee,
        shift: { shiftLabel: 'Full Access (Superadmin)', startTime: '00:00', endTime: '23:59' }
      };
    }

    const now = currentTime instanceof Date ? currentTime : new Date(currentTime);
    const todayStr = toISODate(now);

    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const targetDates = [toISODate(yesterday), todayStr, toISODate(tomorrow)];

    const candidateShifts = this.state.schedule.filter(
      s => s.employeeId === employee.id && targetDates.includes(s.date)
    );

    if (candidateShifts.length === 0) {
      return {
        allowed: false,
        reason: `${employee.name} has no scheduled shift today.`,
        employee,
      };
    }

    let closestShiftLabel = '';

    for (const shift of candidateShifts) {
      const [startH, startM] = shift.startTime.split(':').map(Number);
      const [endH, endM] = shift.endTime.split(':').map(Number);

      const shiftStart = new Date(`${shift.date}T${shift.startTime.padStart(5, '0')}:00`);
      const shiftEnd = new Date(`${shift.date}T${shift.endTime.padStart(5, '0')}:00`);
      
      // If it's a night shift, the end date is pushed to the next calendar day
      if (endH * 60 + endM < startH * 60 + startM) {
        shiftEnd.setDate(shiftEnd.getDate() + 1);
      }

      // Grace period allows clocking in 30 minutes early
      const graceStart = new Date(shiftStart.getTime() - 30 * 60000);

      // Keep track of today's shifts for the fallback error message
      if (shift.date === todayStr) {
        closestShiftLabel = closestShiftLabel ? `${closestShiftLabel}, ${shift.startTime}–${shift.endTime}` : `${shift.startTime}–${shift.endTime}`;
      }

      if (now >= graceStart && now <= shiftEnd) {
        // Lateness is whole minutes (floored) and only counts once it is BEYOND
        // the grace period — mirroring the backend's LatenessGraceMinutes so the
        // number recorded here and the number the server returns always agree.
        const rawLateMins = now > shiftStart ? Math.floor((now - shiftStart) / 60000) : 0;
        const isLate = rawLateMins > staffStore.LATENESS_GRACE_MINUTES;
        const latenessMins = isLate ? rawLateMins : 0;

        const enrichedShift = { ...shift, isLate, latenessMins };

        return {
          allowed: true,
          isLate: isLate,
          reason: isLate 
            ? `Late Clock-in: You are ${latenessMins} minutes late for your ${shift.shiftLabel} shift. This has been logged.` 
            : `Clock-in approved for ${shift.shiftLabel} shift (${shift.startTime} – ${shift.endTime}).`,
          employee,
          shift: enrichedShift,
        };
      }
    }

    const reasonText = closestShiftLabel 
      ? `${employee.name} has a shift today (${closestShiftLabel}), but it's outside the clock-in window.` 
      : `${employee.name} has no scheduled shift right now.`;
    
    return {
      allowed: false,
      reason: reasonText,
      employee,
    };
  }

  /**
 * Clock in an employee for their active shift.
 *
 * IMPORTANT — this is only ever a *first* clock-in for the day.
 *
 * A staff member logging in again (inactivity lock, screen wake, switching screens,
 * switching workspaces) is a SESSION RESUME, not a new shift. If an active,
 * not-yet-clocked-out shift already exists we return it untouched:
 *   - clockInTime      — preserved (never reset to the re-login time)
 *   - isLate/latenessMins — preserved (permanent for the day; never recomputed)
 *   - scheduled* context    — preserved
 * and report `isResume: true` so the caller can skip lateness UI/notifications.
 *
 * The record only becomes non-active on an explicit clockOut(), which is what makes
 * the employee eligible for a genuine new clock-in on their next shift.
 *
 * @param {string} employeeId
 * @param {string} method - 'FINGERPRINT' | 'PIN'
 * @param {object} shift - optional shift info
 * @returns {object} the active record, with { isResume, isLate, latenessMins }
 */
  clockIn(employeeId, method = 'FINGERPRINT', shift = null) {
    if (!this.state.clockedInStaff) {
      this.state.clockedInStaff = {};
    }

    const existing = this.state.clockedInStaff[employeeId];

    // ── Session resume ──────────────────────────────────────────────────
    // An open shift for this employee already exists. Keep every field as-is; only
    // bump lastActiveTime so inactivity timers still work.
    if (existing && !existing.clockOutTime && existing.status !== 'CLOSED') {
      existing.lastActiveTime = new Date().toISOString();
      existing.resumeCount = (existing.resumeCount || 0) + 1;
      this._save();
      return { ...existing, isResume: true };
    }

    // ── First clock-in of the shift ─────────────────────────────────────
    const clockInTime = new Date().toISOString();

    // Lateness is normalised HERE, on the way into the record, so everything
    // downstream (the late modal, the superadmin notification, the Salary &
    // Lateness tab and its deductions) sees the same integer:
    //   - whole minutes only (no floating-point drift)
    //   - 0 while inside the grace period, so no deduction is ever applied
    // The resume branch above is untouched, so lateness never moves mid-shift.
    const rawLateMins = shift && shift.isLate
      ? Math.floor(Number(shift.latenessMins) || 0)
      : 0;
    const latenessMins = rawLateMins > LATENESS_GRACE_MINUTES ? rawLateMins : 0;
    const isLate = latenessMins > 0;

    this.state.clockedInStaff[employeeId] = {
      employeeId,
      status: 'OPEN',
      clockInTime,
      lastActiveTime:       clockInTime,
      method,
      shiftId:              shift ? shift.id : null,
      isLate,
      latenessMins,
      // Schedule context — used by late modal and SA notification
      scheduledShiftLabel:  shift ? (shift.shiftLabel || shift.label || '') : '',
      scheduledStart:       shift ? (shift.startTime || '') : '',
      scheduledEnd:         shift ? (shift.endTime   || '') : '',
      shiftSales:           0,
      orderCount:           0,
      resumeCount:          0,
    };

    this._save();
    return { ...this.state.clockedInStaff[employeeId], isResume: false };
  }

  /**
   * Superadmin manual clock-in override.
   * Clocks in an employee when biometric hardware is down or unreadable.
   * @param {string} employeeId
   * @param {string} reason
   * @param {string} pin - optional 4-digit PIN when called from locked terminal
   */
  async overrideClockIn(employeeId, reason = 'Superadmin Manual Override', pin = '') {
    if (!employeeId) throw new Error('Employee ID is required');
    const { getToken } = await import('./auth.js');
    const token = getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch('/api/v1/time/clock-in-override', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        staff_id: employeeId,
        reason: reason || 'Superadmin Manual Override',
        superadmin_pin: pin || ''
      })
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || data.error || 'Manual override failed');
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const todayShifts = this.getScheduleForDate(todayStr).filter(s => s.employeeId === employeeId);
    const shift = todayShifts[0] || null;

    if (!this.state.clockedInStaff) this.state.clockedInStaff = {};
    this.clockIn(employeeId, 'OVERRIDE', shift);
    if (this.state.clockedInStaff[employeeId]) {
      this.state.clockedInStaff[employeeId].manualOverride = true;
      this.state.clockedInStaff[employeeId].overrideReason = data.reason || reason || 'Superadmin Manual Override';
      this.state.clockedInStaff[employeeId].overrideBy = data.override_by || 'Superadmin';
    }
    try {
      const emp = this.getEmployeeById(employeeId);
      auditLogStore.logMutation({
        action: 'OVERRIDE',
        module: 'TIMECARDS',
        details: `${emp ? emp.name : employeeId} manually clocked in by ${data.override_by || 'Superadmin'} (Reason: ${reason})`,
        target: { id: employeeId, name: emp ? emp.name : 'Employee', entityType: 'EMPLOYEE' }
      });
    } catch (_) {}
    this._save();
    this._notify();

    return data;
  }

  /**
   * Superadmin manual clock-out override.
   * Administratively ends a staff member's shift without requiring their presence.
   * @param {string} employeeId
   * @param {string} reason
   * @param {string} pin - optional 4-digit PIN when called without active session
   */
  async overrideClockOut(employeeId, reason = 'Superadmin Manual Override', pin = '') {
    if (!employeeId) throw new Error('Employee ID is required');
    const { getToken } = await import('./auth.js');
    const token = getToken();
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch('/api/v1/time/clock-out-override', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        staff_id: employeeId,
        reason: reason || 'Superadmin Manual Override',
        superadmin_pin: pin || ''
      })
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || data.error || 'Manual clock-out override failed');
    }

    try {
      const emp = this.getEmployeeById(employeeId);
      auditLogStore.logMutation({
        action: 'OVERRIDE',
        module: 'TIMECARDS',
        details: `${emp ? emp.name : employeeId} manually clocked out by ${data.override_by || 'Superadmin'} (Reason: ${reason})`,
        target: { id: employeeId, name: emp ? emp.name : 'Employee', entityType: 'EMPLOYEE' }
      });
    } catch (_) {}

    this.clockOut(employeeId);
    this._notify();

    return data;
  }

  /**
   * Clock out an active employee, ending the shift.
   *
   * This is the ONLY thing that makes a shift non-active. Until it runs, subsequent
   * logins are treated as session resumes (see clockIn) and the original
   * clock-in time / lateness stay intact.
   * @param {string} employeeId
   */
  clockOut(employeeId) {
    if (!this.state.clockedInStaff || !this.state.clockedInStaff[employeeId]) {
      return null;
    }

    const nowIso = new Date().toISOString();
    const shiftSummary = { ...this.state.clockedInStaff[employeeId], status: 'CLOSED', clockOutTime: nowIso };
    this.resetEmployeeSalaryCycle(employeeId, false);
    delete this.state.clockedInStaff[employeeId];

    if (!this.state.completedShifts) {
      this.state.completedShifts = [];
    }
    this.state.completedShifts.push(shiftSummary);

    this._save();
    return shiftSummary;
  }

  /**
   * Check if employee is currently clocked in (i.e. has an OPEN shift).
   *
   * A record only stops counting as clocked in after an explicit clockOut(), which
   * is what makes the employee eligible for a genuine new clock-in.
   * @param {string} employeeId
   */
  isClockedIn(employeeId) {
    const rec = this.state.clockedInStaff && this.state.clockedInStaff[employeeId];
    if (!rec) return false;
    if (rec.clockOutTime) return false;
    return rec.status !== 'CLOSED';
  }

  /**
   * True when this employee already has an open shift — i.e. a PIN entry now is a
   * session resume, not a first clock-in, and must not recompute lateness.
   * @param {string} employeeId
   */
  hasActiveShift(employeeId) {
    return this.isClockedIn(employeeId);
  }

  /**
   * Returns the late clock-in record for an employee if they are currently
   * clocked in AND their clock-in was marked as late. Used by the late modal.
   * @param {string} employeeId
   * @returns {object|null} The clocked-in record with isLate=true, or null
   */
  getLateClockInDetails(employeeId) {
    const record = this.state.clockedInStaff && this.state.clockedInStaff[employeeId];
    if (record && record.isLate) return record;
    return null;
  }

  /**
   * Get all currently clocked-in staff records.
   */
  getClockedInStaff() {
    return Object.values(this.state.clockedInStaff || {});
  }

  /**
   * Get completed shifts.
   */
  getCompletedShifts() {
    return this.state.completedShifts || [];
  }

  resetSalaryCycle(workspaceId = '', notify = true) {
    const ws = workspaceId || '';
    const stamp = new Date().toISOString();
    if (!this.state.salaryCycleResetAt) this.state.salaryCycleResetAt = {};
    this.state.salaryCycleResetAt[ws] = stamp;
    if (!ws) {
      this.state.salaryCycleResetAt['RESTAURANT'] = stamp;
      this.state.salaryCycleResetAt['BAR_GRILL'] = stamp;
    }
    if (notify) this._notify();
    return stamp;
  }

  resetEmployeeSalaryCycle(employeeId, notify = true) {
    if (!employeeId) return null;
    const stamp = new Date().toISOString();
    if (!this.state.employeeSalaryResetAt) this.state.employeeSalaryResetAt = {};
    this.state.employeeSalaryResetAt[employeeId] = stamp;
    if (notify) this._notify();
    return stamp;
  }

  getSalaryCycleResetAt(workspaceId = '', employeeId = '') {
    const wsMap = this.state.salaryCycleResetAt || {};
    const empMap = this.state.employeeSalaryResetAt || {};
    const candidates = [
      wsMap[''] || '',
      workspaceId ? (wsMap[workspaceId] || '') : '',
      employeeId ? (empMap[employeeId] || '') : ''
    ].filter(Boolean);
    if (candidates.length === 0) return '';
    candidates.sort();
    return candidates[candidates.length - 1];
  }

  deleteShiftRecordLocal(shiftId) {
    if (!shiftId) return;
    if (Array.isArray(this.state.completedShifts)) {
      this.state.completedShifts = this.state.completedShifts.filter(s => s && s.id !== shiftId && s.shiftId !== shiftId);
    }
    if (this.state.clockedInStaff) {
      for (const [empId, rec] of Object.entries(this.state.clockedInStaff)) {
        if (rec && (rec.id === shiftId || rec.shiftId === shiftId)) {
          delete this.state.clockedInStaff[empId];
        }
      }
    }
    this._notify();
  }

  deleteMonthShiftRecordsLocal(monthStr, staffId = '', closedOnly = false) {
    if (!monthStr) return;
    if (Array.isArray(this.state.completedShifts)) {
      this.state.completedShifts = this.state.completedShifts.filter(s => {
        if (!s || !s.clockInTime) return false;
        const ym = String(s.clockInTime).slice(0, 7);
        if (ym !== monthStr) return true;
        if (staffId && s.employeeId !== staffId) return true;
        return false;
      });
    }
    if (!closedOnly && this.state.clockedInStaff) {
      for (const [empId, rec] of Object.entries(this.state.clockedInStaff)) {
        if (!rec || !rec.clockInTime) continue;
        if (staffId && empId !== staffId) continue;
        const ym = String(rec.clockInTime).slice(0, 7);
        if (ym === monthStr) {
          delete this.state.clockedInStaff[empId];
        }
      }
    }
    if (this.state.salaryAdjustments) {
      const [y, m] = monthStr.split('-').map(Number);
      const legacyKey = `${y}-${m}`;
      if (!staffId) {
        delete this.state.salaryAdjustments[monthStr];
        delete this.state.salaryAdjustments[legacyKey];
      } else {
        if (this.state.salaryAdjustments[monthStr]) delete this.state.salaryAdjustments[monthStr][staffId];
        if (this.state.salaryAdjustments[legacyKey]) delete this.state.salaryAdjustments[legacyKey][staffId];
      }
    }
    this._notify();
  }

  /**
   * Get salary adjustments for a period.
   */
  getSalaryAdjustments(periodId) {
    if (!this.state.salaryAdjustments) this.state.salaryAdjustments = {};
    return this.state.salaryAdjustments[periodId] || {};
  }

  /**
   * Set manual override for salary deduction.
   */
  setSalaryAdjustment(periodId, employeeId, amount) {
    if (!this.state.salaryAdjustments) this.state.salaryAdjustments = {};
    if (!this.state.salaryAdjustments[periodId]) this.state.salaryAdjustments[periodId] = {};
    
    if (amount === null) {
      delete this.state.salaryAdjustments[periodId][employeeId];
    } else {
      this.state.salaryAdjustments[periodId][employeeId] = Number(amount);
    }
    
    this._save();
    this._notify();
  }

  /**
   * Get active shift sales for an employee.
   * @param {string} employeeId
   */
  getStaffShiftSales(employeeId) {
    if (!this.state.clockedInStaff || !this.state.clockedInStaff[employeeId]) {
      return 0;
    }
    return this.state.clockedInStaff[employeeId].shiftSales || 0;
  }

  /**
   * Registers a probe the store can ask "is a Z-Report still owed?". Supplied by
   * auditStore (which imports this store, so the dependency must point this way).
   * @param {() => boolean} fn
   */
  setZReportPendingProbe(fn) {
    this._zReportPendingProbe = typeof fn === 'function' ? fn : null;
  }

  /**
   * Zero the shift-sales pill after a Z-Report closes the shift.
   *
   * The Z-Report covers the shared drawer, so the closing cash handler AND any
   * other clocked-in cash handlers are reset. Regular waiters keep their personal
   * tallies. The employee's clock-in record is kept: ending attendance is done
   * with the fingerprint scanner, never here.
   * @param {string[]} employeeIds Extra employee ids to reset (e.g. the closer)
   */
  resetShiftSalesForZReport(employeeIds = []) {
    const clockedIn = this.state.clockedInStaff || {};
    const targets = new Set((employeeIds || []).filter(Boolean));
    Object.keys(clockedIn).forEach(id => {
      if (this.isCashHandler(id)) targets.add(id);
    });

    const stamp = new Date().toISOString();
    let changed = false;
    targets.forEach(id => {
      const rec = clockedIn[id];
      if (!rec || rec.clockOutTime || rec.status === 'CLOSED') return;
      rec.shiftSales = 0;
      rec.orderCount = 0;
      rec.lastZReportAt = stamp;
      delete rec._lastToastTime;
      changed = true;
    });

    if (changed) this._notify();
    return changed;
  }

  /**
   * Record a sale amount under the active employee.
   * @param {string} employeeId
   * @param {number} amount
   */
  recordStaffSale(employeeId, amount) {
    if (!employeeId || amount <= 0) return;

    if (!this.state.clockedInStaff) {
      this.state.clockedInStaff = {};
    }

    // Auto-clock in only when there is genuinely no open shift. hasActiveShift()
    // (not a bare key check) means a closed/clocked-out shift still allows a fresh
    // clock-in, while an open one is preserved.
    if (!this.hasActiveShift(employeeId)) {
      const existingRec = this.state.clockedInStaff[employeeId];
      if (existingRec && (existingRec.clockOutTime || existingRec.status === 'CLOSED')) {
        delete this.state.clockedInStaff[employeeId];
      }
      this.clockIn(employeeId, 'AUTO');
    }

    this.state.clockedInStaff[employeeId].shiftSales = 
      (this.state.clockedInStaff[employeeId].shiftSales || 0) + Number(amount);
    this.state.clockedInStaff[employeeId].orderCount = 
      (this.state.clockedInStaff[employeeId].orderCount || 0) + 1;
    this.state.clockedInStaff[employeeId].lastActiveTime = new Date().toISOString();

    this._save();
  }

  /* ── Permissions ──────────────────────────────────────────────────────── */

  /**
   * Get the full rolePermissions map.
   */
  getRolePermissions(workspaceId = null) {
    const ws = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    let savedPerms = (this.state.permissionsByWorkspace && this.state.permissionsByWorkspace[ws]) 
                     ? this.state.permissionsByWorkspace[ws] 
                     : this.state.rolePermissions;
    
    if (!savedPerms) return JSON.parse(JSON.stringify(SEED_PERMISSIONS));
    
    const merged = JSON.parse(JSON.stringify(SEED_PERMISSIONS));
    for (const [role, perms] of Object.entries(savedPerms)) {
      if (!merged[role]) merged[role] = {};
      for (const [key, val] of Object.entries(perms)) {
        merged[role][key] = val;
      }
    }
    return merged;
  }

  /**
   * Get permissions for a specific role.
   */
  getPermissionsForRole(roleName, workspaceId = null) {
    const perms = this.getRolePermissions(workspaceId);
    return perms[roleName] || {};
  }

  /**
   * Check if a role has a specific permission.
   * @param {string} roleName
   * @param {string} permissionKey
   * @returns {boolean}
   */
  hasPermission(roleName, permissionKey, workspaceId = null) {
    if (!roleName) return false;
    const normalizedRole = String(roleName).toUpperCase().trim();
    if (normalizedRole === 'SUPERADMIN' || normalizedRole === 'ADMIN' || normalizedRole === 'ADMINISTRATOR') return true;
    const perms = this.getRolePermissions(workspaceId);
    return !!(perms[normalizedRole] && perms[normalizedRole][permissionKey]);
  }

  /**
   * Per-person permission check: true when the person's ROLE has the permission
   * (Roles & Permissions matrix) OR the superadmin granted it to this individual
   * in the Staff Directory for the active workspace. Used e.g. to let one waiter
   * (James) use the UJ Assistant without opening it to every waiter.
   */
  /**
   * Per-person permission check:
   * 1. Superadmin role always has all permissions (failsafe).
   * 2. If the employee has an explicit override (true or false), that override
   *    takes precedence over the role's default permission.
   * 3. Otherwise, falls back to role-level permission matrix.
   */
  hasStaffPermission(employeeId, roleName, permissionKey, workspaceId = null) {
    let resolvedId = employeeId ? String(employeeId) : '';
    if (employeeId && !roleName) {
      const emp = this.getEmployeeById(employeeId) || this.getActiveEmployees().find(e => e.name === employeeId);
      if (emp) {
        roleName = emp.role;
        resolvedId = String(emp.id);
      }
    }
    const normalizedRole = String(roleName || '').toUpperCase().trim();
    if (normalizedRole === 'SUPERADMIN' || normalizedRole === 'ADMIN' || normalizedRole === 'ADMINISTRATOR') return true;

    // Check specific employee override first (explicit true OR explicit false)
    const override = this.getStaffPermissionOverride(resolvedId, permissionKey, workspaceId);
    if (typeof override === 'boolean') {
      return override;
    }

    // Fall back to role-level permission matrix
    return this.hasPermission(roleName, permissionKey, workspaceId);
  }

  getStaffPermissionOverride(employeeId, permissionKey, workspaceId = null) {
    if (!employeeId) return undefined;
    const empIdStr = String(employeeId);
    const ws = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    const overrides = this.state.staffPermissionOverrides || {};

    // 1. Check workspace-specific override first if set
    if (ws && overrides[ws]) {
      const wsEmp = overrides[ws][empIdStr] || overrides[ws][employeeId];
      if (wsEmp && typeof wsEmp[permissionKey] === 'boolean') {
        return wsEmp[permissionKey];
      }
    }
    // 2. Check direct employee-level override
    const directEmp = overrides[empIdStr] || overrides[employeeId];
    if (directEmp && typeof directEmp[permissionKey] === 'boolean') {
      return directEmp[permissionKey];
    }
    // 3. Check empty string / global workspace
    if (overrides['']) {
      const globalEmp = overrides[''][empIdStr] || overrides[''][employeeId];
      if (globalEmp && typeof globalEmp[permissionKey] === 'boolean') {
        return globalEmp[permissionKey];
      }
    }
    return undefined;
  }

  setStaffPermissionOverride(employeeId, permissionKey, isGranted, workspaceId = null) {
    if (!employeeId) return;
    const empIdStr = String(employeeId);
    const ws = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    if (!this.state.staffPermissionOverrides) this.state.staffPermissionOverrides = {};

    const granted = !!isGranted;

    // Store in root employee map (so it is accessible anywhere)
    if (!this.state.staffPermissionOverrides[empIdStr]) {
      this.state.staffPermissionOverrides[empIdStr] = {};
    }
    this.state.staffPermissionOverrides[empIdStr][permissionKey] = granted;
    if (employeeId !== empIdStr) {
      if (!this.state.staffPermissionOverrides[employeeId]) this.state.staffPermissionOverrides[employeeId] = {};
      this.state.staffPermissionOverrides[employeeId][permissionKey] = granted;
    }

    // Also store in workspace-nested map
    if (ws) {
      if (!this.state.staffPermissionOverrides[ws]) this.state.staffPermissionOverrides[ws] = {};
      if (!this.state.staffPermissionOverrides[ws][empIdStr]) this.state.staffPermissionOverrides[ws][empIdStr] = {};
      this.state.staffPermissionOverrides[ws][empIdStr][permissionKey] = granted;
    }
    if (!this.state.staffPermissionOverrides['']) this.state.staffPermissionOverrides[''] = {};
    if (!this.state.staffPermissionOverrides[''][empIdStr]) this.state.staffPermissionOverrides[''][empIdStr] = {};
    this.state.staffPermissionOverrides[''][empIdStr][permissionKey] = granted;

    this._save();
    this._notify();
  }

  /**
   * Update a single permission for a role.
   * Failsafe: refuses to modify SUPERADMIN permissions.
   * @param {string} roleName
   * @param {string} permissionKey
   * @param {boolean} isGranted
   * @returns {{ success: boolean, reason?: string }}
   */
  updateRolePermission(roleName, permissionKey, isGranted, workspaceId = null) {
    if (roleName === 'SUPERADMIN') {
      return { success: false, reason: 'Cannot modify SUPERADMIN permissions — this is a failsafe to prevent system lockout.' };
    }
    const ws = workspaceId !== null ? workspaceId : (getWorkspaceId() || '');
    if (!this.state.permissionsByWorkspace) {
      this.state.permissionsByWorkspace = {};
    }
    if (!this.state.permissionsByWorkspace[ws]) {
      // Inherit from global or seed
      this.state.permissionsByWorkspace[ws] = JSON.parse(JSON.stringify(this.getRolePermissions(ws)));
    }
    if (!this.state.permissionsByWorkspace[ws][roleName]) {
      return { success: false, reason: `Unknown role: ${roleName}` };
    }
    this.state.permissionsByWorkspace[ws][roleName][permissionKey] = !!isGranted;
    this._save();
    this._notify();

    try {
      ws.send({
        type: 'PERMISSIONS_UPDATED',
        payload: {
          roleName,
          permissionKey,
          isGranted: !!isGranted,
          workspaceId: ws,
          permissionsByWorkspace: this.state.permissionsByWorkspace
        }
      });
    } catch (_) {}

    try {
      auditLogStore.logMutation({
        action: 'UPDATE',
        module: 'PERMISSIONS',
        target: { id: `role_${roleName.toLowerCase()}`, name: roleName, entityType: 'ROLE' },
        details: `${isGranted ? 'Granted' : 'Revoked'} permission '${permissionKey}' for role ${roleName} in workspace ${ws || 'global'}`
      });
    } catch (_) {}

    return { success: true };
  }

  handlePermissionsUpdate(payload) {
    if (payload && payload.permissionsByWorkspace) {
      this.state.permissionsByWorkspace = payload.permissionsByWorkspace;
      this._save();
      this._notify();
    }
  }

  /**
   * Get the list of all permission keys.
   */
  getPermissionKeys() {
    return [...PERMISSION_KEYS];
  }

  /* ── Stats ────────────────────────────────────────────────────────────── */

  getStats() {
    const active = this.state.employees.filter(e => e.status === 'active').length;
    const inactive = this.state.employees.filter(e => e.status === 'inactive').length;
    const scheduledToday = this.state.schedule.filter(
      s => s.date === toISODate(new Date()) && s.status === 'scheduled'
    ).length;
    const totalHoursThisWeek = this.state.schedule
      .filter(s => {
        const d = new Date(s.date + 'T00:00:00');
        const now = new Date();
        const weekStart = new Date(now);
        weekStart.setDate(now.getDate() - now.getDay());
        weekStart.setHours(0, 0, 0, 0);
        const weekEnd = new Date(weekStart);
        weekEnd.setDate(weekStart.getDate() + 6);
        weekEnd.setHours(23, 59, 59, 999);
        return d >= weekStart && d <= weekEnd;
      })
      .reduce((sum, s) => sum + (s.hours || 0), 0);

    return { active, inactive, scheduledToday, totalHoursThisWeek };
  }

  // NOTE: syncWithBackend() and syncPublicRoster() are defined once, earlier in
  // this class. Previously a second copy of each was declared at the end of the
  // class body. In JS the LAST definition wins, so those broken copies silently
  // shadowed the working ones. They expected `listStaff()` / `getPublicStaffRoster()`
  // to return a bare array, but both endpoints return an object envelope
  // ({ staff: [...] }), so `Array.isArray(...)` was always false and the backend
  // roster was NEVER applied. That left the Directory rendering stale local
  // state (workspace reverting to GLOBAL) and, on a fresh profile, the SEED_EMPLOYEES
  // placeholders that do not exist in the database.
  //
  // Never redeclare these methods here — extend the single canonical definition.
}

export const staffStore = new StaffStore();
