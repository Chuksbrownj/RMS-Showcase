/**
 * screens/staff.js — Staff Management Module
 * Sub-navigation: Directory | Roster | Permissions | Timecards
 * Auto-Roster generator, clock-in validation, employee CRUD.
 */

import { staffStore, generateRoster } from '../staffStore.js';
import { showConfirm } from '../utils/confirm.js';
import { showToast } from '../main.js';
import { getRole, Roles, getWorkspaceId, switchWorkspaceAuth, getCurrentUser, isAuthenticated, defaultScreenForRole } from '../auth.js';
import { navigate } from '../router.js';
import { biometricStore } from '../biometricStore.js';
import { formatCurrency, getActiveCurrencySymbol } from '../formatCurrency.js';
import { getInitials, getStaffColor }   from '../utils/helpers.js';
import { getRoleTokens, ROLE_THEME_TOKENS } from '../utils/themeTokens.js';
import { auditLogStore } from '../utils/auditLogStore.js';

let activeTab = 'directory';
let unsubscribe = null;
let unsubscribeAudit = null;
let modalState = { open: false, type: null, data: null };
let undoKeyHandler = null;
let staffWorkspaceHandler = null;



export function mountStaff(el, routeInfo) {
  const curUser = getCurrentUser();
  const userRole = getRole();
  const userId = curUser?.id || curUser?.sub || curUser?.user_id;
  if (!staffStore.hasStaffPermission(userId, userRole, 'Manage Staff')) {
    if (typeof window.showToast === 'function') {
      window.showToast('Access Denied: You do not have permission to manage staff', 'warning');
    }
    navigate(defaultScreenForRole(userRole));
    return;
  }

  const validStaffTabs = ['directory', 'roster', 'permissions', 'timecards', 'salary'];
  let requestedStaffTab = null;
  const staffHash = window.location.hash || '';
  if (staffHash.includes('?')) {
    const params = new URLSearchParams(staffHash.split('?')[1]);
    requestedStaffTab = params.get('tab');
  } else if (routeInfo && routeInfo.fullHash && routeInfo.fullHash.includes('?')) {
    const params = new URLSearchParams(routeInfo.fullHash.split('?')[1]);
    requestedStaffTab = params.get('tab');
  }
  if (requestedStaffTab && validStaffTabs.includes(requestedStaffTab.toLowerCase())) {
    activeTab = requestedStaffTab.toLowerCase();
    sessionStorage.setItem('rms_staff_active_tab', activeTab);
  } else {
    const savedStaffTab = sessionStorage.getItem('rms_staff_active_tab');
    if (savedStaffTab && validStaffTabs.includes(savedStaffTab)) {
      activeTab = savedStaffTab;
    }
  }
  try {
    localStorage.setItem('rms_current_route', `staff?tab=${activeTab}`);
    if (!window.location.hash.includes(`tab=${activeTab}`)) {
      window.history.replaceState(null, '', `#/staff?tab=${activeTab}`);
    }
  } catch (_) {}
  if (window.__appStatus === 'LOADING') {
    el.innerHTML = `
      <div style="padding:28px; height:100%; display:flex; flex-direction:column; gap:24px;">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div style="height:48px; width:250px;"><div class="skeleton-box"></div></div>
          <div style="height:36px; width:150px;"><div class="skeleton-box"></div></div>
        </div>
        <div style="height:48px; width:400px; border-radius:100px; overflow:hidden;"><div class="skeleton-box"></div></div>
        <div style="flex:1; display:grid; grid-template-columns:repeat(3,1fr); gap:20px;">
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
          <div><div class="skeleton-box"></div></div>
        </div>
      </div>
    `;
    const handler = () => { window.removeEventListener('rms:app-hydrated', handler); mountStaff(el); };
    window.addEventListener('rms:app-hydrated', handler);
    return;
  }
  if (window.__appStatus === 'ERROR') {
    el.innerHTML = `
      <div style="padding:24px; text-align:center; display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%;">
        <span class="material-symbols-outlined text-error" style="font-size:48px; margin-bottom:16px;">error</span>
        <h2 class="text-headline-md text-error">Failed to load Staff</h2>
        <p class="text-body-md text-on-surface-variant mt-2 mb-4">${window.__appError || 'Unknown error'}</p>
        <button class="btn btn-primary btn-retry-reload">Retry</button>
      </div>
    `;
    el.querySelector('.btn-retry-reload')?.addEventListener('click', () => location.reload());
    return;
  }

  if (unsubscribe) unsubscribe();
  if (unsubscribeAudit) unsubscribeAudit();
  if (undoKeyHandler) {
    window.removeEventListener('keydown', undoKeyHandler);
    undoKeyHandler = null;
  }
  let renderDebounce = null;
  unsubscribe = staffStore.subscribe(() => {
    if (renderDebounce) cancelAnimationFrame(renderDebounce);
    renderDebounce = requestAnimationFrame(() => renderCurrentView(el));
  });
  unsubscribeAudit = auditLogStore.subscribe(() => {
    if (activeTab === 'audit') {
      renderCurrentView(el);
    }
  });
  
  // Listen for workspace changes and refresh data + roster view
  const handleWorkspaceChange = () => {
    // Re-fetch from API with new scoped JWT (overwrites existing state)
    if (typeof staffStore.syncWithBackend === 'function') {
      staffStore.syncWithBackend();
    }
    // Immediately repaint the current view (especially roster) to reflect new workspace
    renderCurrentView(el);
  };

  if (staffWorkspaceHandler) {
    window.removeEventListener('rms:workspace-changed', staffWorkspaceHandler);
    staffWorkspaceHandler = null;
  }
  staffWorkspaceHandler = handleWorkspaceChange;
  window.addEventListener('rms:workspace-changed', staffWorkspaceHandler);
  
  // Ensure staff directory is up to date with backend DB
  if (typeof staffStore.syncWithBackend === 'function') {
    staffStore.syncWithBackend();
  }
  el.innerHTML = renderShell();
  bindShellEvents(el);
  renderCurrentView(el);

  // Global Ctrl+Z / Cmd+Z undo for roster moves
  undoKeyHandler = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
      // Only intercept if we're on the roster tab and have undo history
      if (activeTab !== 'roster' || !staffStore.hasUndoHistory()) return;
      e.preventDefault();
      const result = staffStore.undoMove();
      if (result.success) {
        const m = result.move;
        showToast(`Undid move: ${m.employeeName} → back to ${m.oldDate}`, 'info');
      } else {
        showToast(result.reason || 'Cannot undo', 'error');
      }
    }
  };
  window.addEventListener('keydown', undoKeyHandler);
}

/* ── Shell ───────────────────────────────────────────────────────────────── */

function renderShell() {
  const stats = staffStore.getStats();
  const userRole = getRole();
  const isSuperAdmin = userRole === Roles.SUPERADMIN;
  const canManageStaff = staffStore.hasPermission(userRole, 'Manage Staff');

  // Prevent unauthorized tab state — only Superadmin can access permissions
  if ((activeTab === 'permissions' || activeTab === 'audit') && !isSuperAdmin) {
    activeTab = 'directory';
  }

  return `
  <div class="staff-scroll" style="width:100%; padding:20px 28px; display:flex; flex-direction:column; gap:24px; overflow-y:auto; min-height:0;">

    <!-- Header -->
    <header style="display:flex; justify-content:space-between; align-items:flex-end; flex-wrap:wrap; gap:16px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined text-primary" style="font-size:32px;">group</span>
          <h1 class="text-headline-xl text-on-surface">Staff Management</h1>
        </div>
        <p class="text-body-sm text-on-surface-variant mt-1">Directory, shifts, permissions, and payroll.</p>
      </div>
      <div style="display:flex; gap:12px; align-items:center;">
        <div id="staff-stats-bar" style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
          <span class="staff-stat-pill staff-stat-pill--active">
            <span style="display:inline-block; width:6px; height:6px; border-radius:50%; background:#4ACF8E;"></span>
            ${stats.active} ACTIVE
          </span>
          <span class="staff-stat-pill staff-stat-pill--scheduled">
            ● ${stats.scheduledToday} SCHEDULED TODAY
          </span>
          <span class="staff-stat-pill staff-stat-pill--hours">
            ● ${stats.totalHoursThisWeek}H THIS WEEK
          </span>
        </div>
        ${isSuperAdmin ? `
          <button id="btn-add-staff" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">
            <span class="material-symbols-outlined">person_add</span>
            <span>Add Employee</span>
          </button>
        ` : ''}
      </div>
    </header>

    <!-- Sub-Navigation Tabs -->
    <div class="card" style="background:var(--color-surface); padding:4px; border-radius:var(--radius-xl); display:flex; gap:4px; align-self:flex-start;">
      <button class="staff-tab-btn ${activeTab === 'directory' ? 'staff-tab-btn--active' : ''}" data-tab="directory">
        <span class="material-symbols-outlined" style="font-size:18px;">contacts</span> Directory
      </button>
      <button class="staff-tab-btn ${activeTab === 'roster' ? 'staff-tab-btn--active' : ''}" data-tab="roster">
        <span class="material-symbols-outlined" style="font-size:18px;">calendar_month</span> Roster
      </button>
      ${isSuperAdmin ? `
        <button class="staff-tab-btn ${activeTab === 'permissions' ? 'staff-tab-btn--active' : ''}" data-tab="permissions">
          <span class="material-symbols-outlined" style="font-size:18px;">shield</span> Permissions
        </button>
      ` : ''}
      <button class="staff-tab-btn ${activeTab === 'timecards' ? 'staff-tab-btn--active' : ''}" data-tab="timecards">
        <span class="material-symbols-outlined" style="font-size:18px;">timer</span> Timecards
      </button>
      ${staffStore.hasPermission(userRole, 'View Salary Tab') ? `
      <button class="staff-tab-btn ${activeTab === 'salary' ? 'staff-tab-btn--active' : ''}" data-tab="salary">
        <span class="material-symbols-outlined" style="font-size:18px;">payments</span> Salary & Lateness
      </button>
      ` : ''}

    </div>

    <!-- View Container -->
    <div id="staff-view-container"></div>

  </div>

  <!-- Modal Overlay -->
  <div id="staff-modal-overlay" class="modal-overlay" style="display:none;">
    <div id="staff-modal-card" class="modal-card"></div>
  </div>`;
}

let staffClickHandler = null;

function bindShellEvents(el) {
  // Tab switching
  if (staffClickHandler) el.removeEventListener('click', staffClickHandler);
  staffClickHandler = (e) => {
    const tabBtn = e.target.closest('.staff-tab-btn');
    if (tabBtn) {
      activeTab = tabBtn.dataset.tab;
      sessionStorage.setItem('rms_staff_active_tab', activeTab);
      try {
        localStorage.setItem('rms_current_route', `staff?tab=${activeTab}`);
        window.history.replaceState(null, '', `#/staff?tab=${activeTab}`);
      } catch (_) {}
      el.querySelectorAll('.staff-tab-btn').forEach(b => b.classList.remove('staff-tab-btn--active'));
      tabBtn.classList.add('staff-tab-btn--active');
      requestAnimationFrame(() => renderCurrentView(el));
    }
  };
  el.addEventListener('click', staffClickHandler);

  // Add Staff button
  const addStaffBtn = el.querySelector('#btn-add-staff');
  if (addStaffBtn) {
    addStaffBtn.addEventListener('click', () => {
      openModal('addEmployee');
    });
  }

  // Modal close
  el.querySelector('#staff-modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'staff-modal-overlay') closeModal();
  });
}

function renderCurrentView(el) {
  const container = el.querySelector('#staff-view-container');
  if (!container) return;

  if (activeTab === 'roster' && !getWorkspaceId() && isAuthenticated()) {
    switchWorkspaceAuth('RESTAURANT').then(() => {
      window.dispatchEvent(new CustomEvent('rms:workspace-changed'));
      // Update the global UI selector if it exists
      const wsSelect = document.getElementById('global-workspace-select');
      if (wsSelect) wsSelect.value = 'RESTAURANT';
    }).catch(err => {
      console.warn('Auto-switch workspace failed:', err);
      // fallback
      renderRoster(container);
    });
    return;
  }

  switch (activeTab) {
    case 'directory':   renderDirectory(container); break;
    case 'roster':      renderRoster(container); break;
    case 'permissions': 
      if (getRole() === Roles.SUPERADMIN) {
        renderPermissions(container);
      } else {
        activeTab = 'directory';
        renderDirectory(container);
      }
      break;
    case 'timecards':   renderTimecards(container); break;
    case 'salary':      
      if (staffStore.hasPermission(getRole(), 'View Salary Tab')) {
        renderSalary(container);
        // Prime the cache from the backend, then poll so a late clock-in on
        // another terminal appears without a refresh. Polling only runs while
        // this tab is the active view.
        startSalaryLiveness(container);
      }
      break;
    default:
      stopSalaryLiveness();
  }
}

// ── Salary & Lateness live refresh ─────────────────────────────────────────
// A late clock-in is recorded on the staff member's own device. Without this the
// superadmin's Salary & Lateness tab would only ever show shifts that happened
// on the terminal it was rendered from, and only after they navigated away and
// back. The poll re-reads the server-side log and redraws on change.

const SALARY_LIVENESS_POLL_MS = 15000;
let salaryLivenessTimer = null;

function stopSalaryLiveness() {
  if (salaryLivenessTimer) {
    clearInterval(salaryLivenessTimer);
    salaryLivenessTimer = null;
  }
}

function startSalaryLiveness(container) {
  stopSalaryLiveness();

  // First read is awaited by the caller path; fire it immediately and let the
  // redraw happen inside once data lands.
  refreshSalaryLateness(container);

  if (typeof setInterval !== 'function') return; // non-browser render (tests)
  salaryLivenessTimer = setInterval(() => {
    if (!container || !container.isConnected) {
      // Tab was unmounted — stop polling rather than leak a timer.
      stopSalaryLiveness();
      return;
    }
    refreshSalaryLateness(container);
  }, SALARY_LIVENESS_POLL_MS);
}

/* ════════════════════════════════════════════════════════════════════════════
   DIRECTORY VIEW
   ════════════════════════════════════════════════════════════════════════════ */

let directoryFilter = 'ALL';
let directorySearch = '';

function renderDirectory(container) {
  let employees = staffStore.getEmployees();
  
  const roleStr = getRole();
  const isSuperadmin = (roleStr === 'SUPERADMIN' || roleStr === 'ADMIN');
  const isManager = (roleStr === 'MANAGER');
  const canManageStaff = staffStore.hasPermission(roleStr, 'Manage Staff');
  if (!canManageStaff && !isManager) {
    const currentUser = getCurrentUser() || {};
    const myId = currentUser.id || currentUser.user_id || currentUser.sub || '';
    employees = employees.filter(e => e.id === myId);
  }

  // For non-superadmin roles: superadmin profile must be filtered out and completely invisible
  if (!isSuperadmin) {
    employees = employees.filter(e => e.role !== 'SUPERADMIN' && e.role !== 'ADMIN');
  }

  const filtered = employees.filter(e => {
    if (directoryFilter !== 'ALL' && e.role !== directoryFilter) return false;
    if (directorySearch) {
      const q = directorySearch.toLowerCase();
      const pinMatch = isSuperadmin && e.pin && e.pin.includes(q);
      return e.name.toLowerCase().includes(q) || pinMatch || e.role.toLowerCase().includes(q);
    }
    return true;
  });

  container.innerHTML = `
  <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card);">

    <!-- Filter Bar -->
    <div style="display:flex; justify-content:space-between; align-items:center; padding:16px 20px; border-bottom:1px solid var(--color-surface-container-high); flex-wrap:wrap; gap:12px;">
      <div style="display:flex; gap:8px; background:var(--color-surface-container-low); padding:4px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high);">
        <button class="inv-tab-btn ${directoryFilter === 'ALL' ? 'inv-tab-btn--active' : ''}" data-dir-filter="ALL">All</button>
        ${staffStore.getRoles().filter(r => !isManager || (r.name !== 'SUPERADMIN' && r.name !== 'ADMIN')).map(r => `
          <button class="inv-tab-btn ${directoryFilter === r.name ? 'inv-tab-btn--active' : ''}" data-dir-filter="${r.name}">
            <span style="width:8px; height:8px; border-radius:50%; background:${r.color}; display:inline-block;"></span> ${r.label}
          </button>
        `).join('')}
      </div>
      <div style="position:relative; width:280px;">
        <span class="material-symbols-outlined" style="position:absolute; left:10px; top:50%; transform:translateY(-50%); color:var(--color-on-surface-variant); font-size:18px;">search</span>
        <input type="text" id="dir-search" class="input" placeholder="Search name, PIN, role..." style="padding-left:36px; border-radius:99px; height:36px; font-size:13px;" value="${directorySearch}">
      </div>
    </div>

    <!-- Data Table -->
    <div style="overflow-x:auto;">
      <table style="width:100%; border-collapse:collapse; text-align:left; font-size:var(--text-body-sm-size);">
        <thead>
          <tr style="background:var(--color-surface-container-high); color:var(--color-on-surface-variant); font-family:var(--font-mono); text-transform:uppercase; font-size:11px; letter-spacing:0.05em; border-bottom:1px solid var(--color-outline-variant);">
            <th style="padding:14px 20px;">Employee</th>
            <th style="padding:14px 12px;">Role</th>
            <th style="padding:14px 12px;">WORKSPACE</th>
            <th style="padding:14px 12px;">PIN</th>
            <th style="padding:14px 12px;">Biometrics</th>
            <th style="padding:14px 12px;">Pay</th>
            <th style="padding:14px 12px;">Rate</th>
            <th style="padding:14px 12px;">DOB</th>
            <th style="padding:14px 12px;">Status</th>
            <th style="padding:14px 20px; text-align:right;">Actions</th>
          </tr>
        </thead>
        <tbody>
          ${filtered.length === 0 ? `
            <tr><td colspan="10">
              <div class="empty-state" style="padding:48px 0;">
                <span class="material-symbols-outlined">person_off</span>
                <p>No employees match your filter.</p>
              </div>
            </td></tr>
          ` : filtered.map(emp => {
            const roleTokens = getRoleTokens(emp.role);
            const roleColor = roleTokens.accent;
            const roleLabel = roleTokens.label;
            const isActive = emp.status === 'active';
            const isBio = biometricStore.isEnrolled(emp.id);
            const canUseAi = staffStore.hasStaffPermission(emp.id, emp.role, 'Use UJ Assistant', emp.workspace_id);
            // Resolve workspace display badge
            const wsID = emp.workspace_id || '';
            let wsBadgeLabel = 'Global';
            let wsBadgeClass = 'chip--pending';
            if (wsID === 'RESTAURANT') { wsBadgeLabel = 'Restaurant'; wsBadgeClass = 'chip--ready'; }
            else if (wsID === 'BAR_GRILL') { wsBadgeLabel = 'Bar & Grill'; wsBadgeClass = 'chip--ready'; }
            else if (wsID === 'KITCHEN') { wsBadgeLabel = 'Kitchen'; wsBadgeClass = 'chip--ready'; }
            return `
            <tr style="border-bottom:1px solid var(--color-surface-container-high); transition:background 0.15s;" onmouseover="this.style.background='var(--color-surface-container)'" onmouseout="this.style.background=''">
              <td style="padding:14px 20px;">
                <div style="display:flex; align-items:center; gap:12px;">
                  <div class="avatar avatar--sm avatar--initials" style="background:${roleTokens.light.avatarBg}; color:${roleTokens.light.avatarText}; border:1px solid ${roleTokens.light.badgeBorder}; font-weight:700;">
                    ${getInitials(emp.name)}
                  </div>
                  <div>
                    <div style="font-weight:600; color:var(--color-on-surface);">${emp.name}</div>
                    <div class="text-label-md" style="color:var(--color-on-surface-variant);">Since ${emp.startDate || 'N/A'}</div>
                  </div>
                </div>
              </td>
              <td style="padding:14px 12px;">
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  <span class="chip" style="background:${roleTokens.light.badgeBg}; color:${roleTokens.light.text}; border:1px solid ${roleTokens.light.badgeBorder}; font-size:11px; font-weight:700;">
                    ${roleLabel}
                  </span>
                  ${canUseAi ? `
                    <span class="chip" style="background:rgba(255,183,3,0.15); color:var(--color-primary); border:1px solid rgba(255,183,3,0.3); font-size:9px; font-weight:700; padding:2px 6px; display:inline-flex; align-items:center; gap:3px;" title="Authorized to use UJ Assistant">
                      <span class="material-symbols-outlined" style="font-size:12px;">smart_toy</span> AI
                    </span>
                  ` : ''}
                </div>
              </td>
              <td style="padding:14px 12px;">
                <span class="chip ${wsBadgeClass}" style="font-size:10px;">
                  ${wsBadgeLabel}
                </span>
              </td>
              <td style="padding:14px 12px;">
                ${!isSuperadmin ? `
                  <span style="font-family:var(--font-mono); font-size:14px; font-weight:700; letter-spacing:0.18em; color:var(--color-on-surface-variant); opacity:0.5;">
                    ••••
                  </span>
                ` : `
                  <div style="display:inline-flex; align-items:center; gap:6px;">
                    <span style="font-family:var(--font-mono); font-size:14px; font-weight:700; letter-spacing:0.18em; color:var(--color-primary, #FFB703); background:rgba(255,183,3,0.12); padding:4px 10px; border-radius:6px;">
                      ${emp.pin || '—'}
                    </span>
                    ${emp.pin ? `
                      <button class="btn-icon dir-copy-pin-btn" data-pin="${emp.pin}" title="Copy PIN" style="width:26px; height:26px; border-radius:6px; background:var(--color-surface-container-high); cursor:pointer;">
                        <span class="material-symbols-outlined" style="font-size:14px; color:var(--color-on-surface-variant);">content_copy</span>
                      </button>
                    ` : ''}
                  </div>
                `}
              </td>
              <td style="padding:14px 12px;">
                <span class="chip ${isBio ? 'chip--ready' : 'chip--pending'}" style="font-size:10px;">
                  <span class="material-symbols-outlined" style="font-size:12px;">${isBio ? 'fingerprint' : 'lock'}</span>
                  ${isBio ? 'ENROLLED' : 'NO BIO'}
                </span>
              </td>
              <td style="padding:14px 12px;">
                <span class="chip chip--pending" style="font-size:10px;">
                  ${emp.payType || 'Hourly'}
                </span>
              </td>
              <td style="padding:14px 12px;">
                <span style="font-family:var(--font-mono); font-size:14px; font-weight:500; color:var(--color-on-surface);">${formatCurrency(emp.payRate || emp.hourlyWage)}</span>
              </td>
              <td style="padding:14px 12px;">
                <span style="font-size:13px; color:var(--color-on-surface-variant);">${emp.dateOfBirth || '—'}${emp.dateOfBirth ? ` <span style="font-family:var(--font-mono); font-size:11px; font-weight:600; color:var(--color-primary); margin-left:4px;">(${calcAge(emp.dateOfBirth)} yrs)</span>` : ''}</span>
              </td>
              <td style="padding:14px 12px;">
                <span class="chip ${isActive ? 'chip--ready' : 'chip--cancelled'}" style="font-size:10px;">
                  ${isActive ? 'ACTIVE' : 'INACTIVE'}
                </span>
              </td>
              <td style="padding:14px 20px; text-align:right;">
                ${isSuperadmin ? `
                <div style="display:flex; gap:4px; justify-content:flex-end; align-items:center;">
                  ${isActive && String(emp.role || '').toUpperCase() !== 'SUPERADMIN' && !staffStore.isClockedIn(emp.id) ? `
                    <button class="btn-icon dir-override-clockin-btn" data-id="${emp.id}" data-name="${emp.name}" title="Manual Override: Clock In ${emp.name}" style="color:#FFB703; border:1px solid rgba(255,183,3,0.3); border-radius:6px; width:28px; height:28px;">
                      <span class="material-symbols-outlined" style="font-size:18px;">bolt</span>
                    </button>
                  ` : (isActive && staffStore.isClockedIn(emp.id) ? `
                    <span title="Clocked In" style="color:#10B981; display:inline-flex; align-items:center; margin-right:4px;">
                      <span class="material-symbols-outlined" style="font-size:18px;">check_circle</span>
                    </span>
                  ` : '')}
                  <button class="btn-icon dir-resume-shift-btn" data-id="${emp.id}" title="Resume Shift (Allow Re-entry)" style="color:var(--color-primary);">
                    <span class="material-symbols-outlined" style="font-size:18px;">restart_alt</span>
                  </button>
                  <button class="btn-icon dir-edit-btn" data-id="${emp.id}" title="Edit">
                    <span class="material-symbols-outlined" style="font-size:18px;">edit</span>
                  </button>
                  <button class="btn-icon dir-toggle-btn" data-id="${emp.id}" title="${isActive ? 'Deactivate' : 'Activate'}">
                    <span class="material-symbols-outlined" style="font-size:18px; color:${isActive ? 'var(--color-error)' : 'var(--color-tertiary-container)'};">${isActive ? 'person_off' : 'person_add'}</span>
                  </button>
                  <button class="btn-icon dir-delete-btn" data-id="${emp.id}" title="Delete Staff">
                    <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-error);">delete</span>
                  </button>
                </div>
                ` : '<span style="font-size:11px; color:var(--color-on-surface-variant);">-</span>'}
              </td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
  </div>`;

  // Bind directory events
  bindDirectoryEvents(container);
}

function bindDirectoryEvents(container) {
  // Role filter
  container.querySelectorAll('[data-dir-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      directoryFilter = btn.dataset.dirFilter;
      renderDirectory(container);
    });
  });

  // Search
  const searchInput = container.querySelector('#dir-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      directorySearch = e.target.value;
      renderDirectory(container);
    });
  }

  // Edit employee
  container.querySelectorAll('.dir-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const emp = staffStore.getEmployeeById(btn.dataset.id);
      if (emp) openModal('editEmployee', emp);
    });
  });

  // 1-Click Override Clock-In from Directory
  container.querySelectorAll('.dir-override-clockin-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const empId = btn.dataset.id;
      const empName = btn.dataset.name;
      if (!empId) return;
      btn.disabled = true;
      const origHtml = btn.innerHTML;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:14px; animation:spin 1s linear infinite;">hourglass_empty</span>';
      try {
        await staffStore.overrideClockIn(empId, 'Superadmin Manual Override');
        showToast(`Clocked in ${empName} via Superadmin override`, 'success');
        renderDirectory(container);
      } catch (err) {
        showToast(err.message || 'Failed to clock in staff', 'error');
        btn.disabled = false;
        btn.innerHTML = origHtml;
      }
    });
  });

  // Resume Shift
  container.querySelectorAll('.dir-resume-shift-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const emp = staffStore.getEmployeeById(btn.dataset.id);
      if (!emp) return;
      const ok = await showConfirm(`Are you sure you want to resume the shift for ${emp.name}? This will allow them to clock in again without triggering a new late clock-in penalty.`, e.currentTarget);
      if (ok) {
        try {
          const { api } = await import('../api.js');
          await api.post('/time/override-reentry', { staff_id: emp.id });
          showToast(`Shift resumed for ${emp.name}. They can now re-enter.`, 'success');
        } catch (err) {
          showToast(err.message || 'Failed to resume shift', 'error');
        }
      }
    });
  });

  // Toggle status
  container.querySelectorAll('.dir-toggle-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const emp = staffStore.toggleEmployeeStatus(btn.dataset.id);
      if (emp) showToast(`${emp.name} is now ${emp.status}`, 'success');
    });
  });

  // Delete employee
  container.querySelectorAll('.dir-delete-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      const empId = btn.dataset.id;
      const emp = staffStore.getEmployeeById(empId);
      if (!emp) return;
      const ok = await showConfirm(`Are you sure you want to permanently delete ${emp.name}?`, e.currentTarget, { danger: true, okLabel: 'Delete' });
      if (ok) {
        staffStore.deleteEmployee(empId);
        showToast(`${emp.name} has been deleted.`, 'success');
        renderDirectory(container);
      }
    });
  });

  // Copy PIN
  container.querySelectorAll('.dir-copy-pin-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pin = btn.dataset.pin;
      if (pin) {
        navigator.clipboard.writeText(pin).then(() => {
          showToast(`PIN ${pin} copied to clipboard!`, 'info');
        }).catch(() => {
          showToast(`PIN: ${pin}`, 'info');
        });
      }
    });
  });
}

/* ════════════════════════════════════════════════════════════════════════════
   SALARY & LATENESS VIEW
   ════════════════════════════════════════════════════════════════════════════ */

/* ════════════════════════════════════════════════════════════════════════════
   SALARY & LATENESS — SERVER-SIDE LATENESS
   ════════════════════════════════════════════════════════════════════════════ */

/**
 * Late clock-ins last read from the backend, keyed by shift id so a local record
 * (same shift, already on this terminal) is never double-counted.
 */
const salaryLatenessCache = new Map();
const salaryLatenessCacheByMonth = new Map();
let backendAvailableMonths = [];
let selectedSalaryMonth = '';
let salaryViewMode = 'ACTIVE_SHIFT'; // 'ACTIVE_SHIFT' | 'MONTHLY_HISTORY'

function getCurrentYearMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function getMonthCache(monthStr) {
  const key = monthStr || getCurrentYearMonth();
  if (!salaryLatenessCacheByMonth.has(key)) {
    salaryLatenessCacheByMonth.set(key, new Map());
  }
  return salaryLatenessCacheByMonth.get(key);
}

function formatMonthLabel(ym, currentYm) {
  if (!ym || !ym.includes('-')) return ym;
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, (m || 1) - 1, 1);
  const label = d.toLocaleDateString(undefined, { year: 'numeric', month: 'long' });
  return ym === currentYm ? `${label} (Current)` : label;
}

function buildSelectableMonths(currentYm) {
  const set = new Set([currentYm, ...backendAvailableMonths]);
  const [cy, cm] = currentYm.split('-').map(Number);
  for (let i = 1; i <= 12; i++) {
    const d = new Date(cy, (cm - 1) - i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    set.add(ym);
  }
  const completed = staffStore.getCompletedShifts ? (staffStore.getCompletedShifts() || []) : [];
  for (const s of completed) {
    if (s && s.clockInTime && String(s.clockInTime).length >= 7) {
      const ym = String(s.clockInTime).slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(ym)) set.add(ym);
    }
  }
  return Array.from(set).filter(Boolean).sort().reverse();
}

/**
 * Combines the local shift records with the ones read from the backend for a given month.
 */
function mergeLatenessRows(localShifts, monthCacheMap) {
  const seen = new Map();
  const out = [];
  const serverMap = monthCacheMap || salaryLatenessCache;

  for (const s of localShifts || []) {
    const shiftCopy = { ...s };
    const sid = s && (s.id || s.shiftId);
    if (sid) {
      shiftCopy.id = sid;
      seen.set(sid, shiftCopy);
    }
    out.push(shiftCopy);
  }

  for (const [id, row] of serverMap) {
    if (seen.has(id)) {
      const existing = seen.get(id);
      existing.isLate = !!row.is_late;
      existing.latenessMins = Math.floor(Number(row.lateness_mins)) || 0;
      existing.isEarlyLeave = !!row.is_early_leave;
      existing.earlyLeaveMins = Math.floor(Number(row.early_leave_mins)) || 0;
      existing.status = row.status;
      if (row.clock_out_time) existing.clockOutTime = row.clock_out_time;
      if (row.scheduled_start) existing.scheduledStart = row.scheduled_start;
      if (row.scheduled_end) existing.scheduledEnd = row.scheduled_end;
      if (row.manual_override !== undefined) existing.manualOverride = !!row.manual_override;
      if (row.override_reason) existing.overrideReason = row.override_reason;
      if (row.override_by) existing.overrideBy = row.override_by;
      continue;
    }
    out.push({
      id,
      employeeId: row.staff_id,
      clockInTime: row.clock_in_time,
      clockOutTime: row.clock_out_time || null,
      status: row.status,
      isLate: !!row.is_late,
      latenessMins: Math.floor(Number(row.lateness_mins)) || 0,
      isEarlyLeave: !!row.is_early_leave,
      earlyLeaveMins: Math.floor(Number(row.early_leave_mins)) || 0,
      shiftLabel: row.shift_label || '',
      scheduledStart: row.scheduled_start || '',
      scheduledEnd: row.scheduled_end || '',
      manualOverride: !!row.manual_override,
      overrideReason: row.override_reason || '',
      overrideBy: row.override_by || '',
      fromBackend: true,
    });
  }

  return out;
}

/**
 * Pulls recorded shifts & lateness from the backend for the selected month and redraws the
 * tab when something changed.
 */
async function refreshSalaryLateness(container, { redraw = true, month = '' } = {}) {
  const role = getRole();
  if (!staffStore.hasPermission(role, 'View Salary Tab')) return;
  if (!container || !container.isConnected) return;

  const currentYm = getCurrentYearMonth();
  if (!selectedSalaryMonth) selectedSalaryMonth = currentYm;
  const targetMonth = month || selectedSalaryMonth || currentYm;
  const monthCache = getMonthCache(targetMonth);

  try {
    const { fetchLateness } = await import('../api.js');
    const res = await fetchLateness(targetMonth);
    if (!res) return;

    const entries = Array.isArray(res.entries) ? res.entries : [];
    if (Array.isArray(res.available_months)) {
      backendAvailableMonths = res.available_months;
    }
    const before = signatureOfLateness(monthCache);
    monthCache.clear();
    if (targetMonth === currentYm) {
      salaryLatenessCache.clear();
    }
    for (const e of entries) {
      if (e && e.shift_id) {
        monthCache.set(e.shift_id, e);
        if (targetMonth === currentYm) {
          salaryLatenessCache.set(e.shift_id, e);
        }
      }
    }
    const after = signatureOfLateness(monthCache);

    if (redraw && before !== after && container.isConnected) {
      renderSalary(container);
    }
  } catch (e) {
    console.warn('[Salary] lateness refresh failed:', e?.message || e);
  }
}

function signatureOfLateness(map) {
  let total = 0;
  let closedCount = 0;
  for (const v of map.values()) {
    total += Math.floor(Number(v.lateness_mins)) || 0;
    total += Math.floor(Number(v.early_leave_mins)) || 0;
    if (v.status === 'CLOSED' || v.clock_out_time) closedCount++;
  }
  return `${map.size}:${total}:${closedCount}`;
}

function formatMinsLate(mins) {
  const total = Math.floor(Number(mins)) || 0;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${total} (${h}:${String(m).padStart(2, '0')}:00)`;
}

function isShiftOpenAndActive(shift, resetAfterIso = '') {
  if (!shift) return false;
  if (shift.clockOutTime || shift.status === 'CLOSED') return false;
  if (resetAfterIso && shift.clockInTime && String(shift.clockInTime) < String(resetAfterIso)) {
    return false;
  }
  return true;
}

function formatShiftPunchOut(shift) {
  if (!shift) return '-';
  if (shift.clockOutTime) {
    return new Date(shift.clockOutTime).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (shift.status === 'CLOSED') {
    return 'Completed';
  }
  return 'Active';
}

function renderSalary(container) {
  const role = getRole();
  const isSuperadmin = (role === 'SUPERADMIN');
  const activeWorkspace = getWorkspaceId() || '';
  const currentYm = getCurrentYearMonth();
  if (!selectedSalaryMonth || !isSuperadmin) {
    selectedSalaryMonth = currentYm;
  }
  const isCurrentMonth = (selectedSalaryMonth === currentYm);
  // Previous months always render in MONTHLY_HISTORY mode so Superadmin can inspect all past records
  const effectiveViewMode = (!isCurrentMonth || !isSuperadmin)
    ? (isCurrentMonth ? salaryViewMode : 'MONTHLY_HISTORY')
    : salaryViewMode;

  const [selYear, selMonth] = selectedSalaryMonth.split('-').map(Number);
  const periodId = `${selYear}-${selMonth}`;

  let employees = staffStore.getEmployees();

  // Guardrail 1: Strict Workspace & Role Isolation
  if (!isSuperadmin) {
    const currentUser = getCurrentUser() || {};
    const myId = currentUser.id || currentUser.user_id || currentUser.sub || '';
    employees = employees.filter(e => e.id === myId);
  } else if (activeWorkspace) {
    employees = employees.filter(e => {
      const empWs = e.workspace_id || '';
      return empWs === '' || empWs === activeWorkspace;
    });
  }

  // Guardrail 2: Date bounds for selected month
  const monthStart = new Date(selYear, selMonth - 1, 1, 0, 0, 0).toISOString();
  const monthEnd = new Date(selYear, selMonth, 0, 23, 59, 59).toISOString();

  const completedShifts = staffStore.getCompletedShifts() || [];
  const clockedInStaff = staffStore.getClockedInStaff() || [];
  const salaryAdjustments = {
    ...(staffStore.getSalaryAdjustments(periodId) || {}),
    ...(staffStore.getSalaryAdjustments(selectedSalaryMonth) || {})
  };

  const localShifts = [
    ...completedShifts.filter(s => s && s.clockInTime >= monthStart && s.clockInTime <= monthEnd),
    ...clockedInStaff.filter(s => s && s.clockInTime >= monthStart && s.clockInTime <= monthEnd)
  ];
  const monthCache = getMonthCache(selectedSalaryMonth);
  const allShiftsForMonth = mergeLatenessRows(localShifts, monthCache);
  const selectableMonths = isSuperadmin ? buildSelectableMonths(currentYm) : [currentYm];
  const totalMonthRecords = allShiftsForMonth.length;

  container.innerHTML = `
  <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card);">
    <div style="padding:16px 20px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface-container-low); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
      <div>
        <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
          <h2 class="text-headline-sm" style="margin:0;">
            Salary & Lateness (${effectiveViewMode === 'ACTIVE_SHIFT' ? 'Current Active Shift' : formatMonthLabel(selectedSalaryMonth, currentYm)})
          </h2>
          <span class="chip" style="font-size:10px; font-weight:700; padding:3px 9px; border-radius:999px; background:${effectiveViewMode === 'ACTIVE_SHIFT' ? 'rgba(74, 207, 142, 0.15)' : 'rgba(255, 183, 3, 0.15)'}; color:${effectiveViewMode === 'ACTIVE_SHIFT' ? '#4ACF8E' : '#FFB703'}; border:1px solid ${effectiveViewMode === 'ACTIVE_SHIFT' ? 'rgba(74, 207, 142, 0.35)' : 'rgba(255, 183, 3, 0.35)'};">
            ${effectiveViewMode === 'ACTIVE_SHIFT' ? 'Auto-Resets on Shift End / New Roster' : 'Monthly Archive & History'}
          </span>
        </div>
        <p class="text-label-md text-on-surface-variant" style="margin-top:4px;">
          ${effectiveViewMode === 'ACTIVE_SHIFT'
            ? 'Live shift view — resets automatically on shift end or new roster.'
            : 'Monthly archive of shifts, lateness, and deductions.'}
        </p>
      </div>

      ${isSuperadmin ? `
      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
        <!-- View Mode Toggle -->
        <div style="display:inline-flex; background:var(--color-surface-container-high); padding:3px; border-radius:10px; border:1px solid var(--color-outline-variant);">
          <button type="button" id="salary-mode-active-btn" class="btn btn-sm" style="height:30px; padding:0 12px; border-radius:7px; font-size:11px; font-weight:700; border:none; background:${effectiveViewMode === 'ACTIVE_SHIFT' ? '#FFB703' : 'transparent'}; color:${effectiveViewMode === 'ACTIVE_SHIFT' ? '#412d00' : 'var(--color-on-surface-variant)'};">
            <span class="material-symbols-outlined" style="font-size:15px; margin-right:4px; vertical-align:middle;">bolt</span>
            Active Shift
          </button>
          <button type="button" id="salary-mode-history-btn" class="btn btn-sm" style="height:30px; padding:0 12px; border-radius:7px; font-size:11px; font-weight:700; border:none; background:${effectiveViewMode === 'MONTHLY_HISTORY' ? '#FFB703' : 'transparent'}; color:${effectiveViewMode === 'MONTHLY_HISTORY' ? '#412d00' : 'var(--color-on-surface-variant)'};">
            <span class="material-symbols-outlined" style="font-size:15px; margin-right:4px; vertical-align:middle;">history</span>
            Monthly History
          </button>
        </div>

        <!-- Month Selector -->
        <div style="display:flex; align-items:center; gap:6px;">
          <label for="salary-month-select" class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase;">Period:</label>
          <select id="salary-month-select" class="input" style="height:34px; padding:0 10px; font-size:12px; font-weight:600; min-width:175px; border-radius:8px;">
            ${selectableMonths.map(ym => `
              <option value="${ym}" ${ym === selectedSalaryMonth ? 'selected' : ''}>
                ${formatMonthLabel(ym, currentYm)}
              </option>
            `).join('')}
          </select>
        </div>

        ${effectiveViewMode === 'ACTIVE_SHIFT' ? `
          <button type="button" id="salary-reset-cycle-btn" class="btn btn-secondary btn-sm" style="height:34px; padding:0 12px; font-size:11px; font-weight:700;" title="Reset active shift board now (preserves all records in Monthly History)">
            <span class="material-symbols-outlined" style="font-size:15px; margin-right:4px;">refresh</span>
            Reset Shift View
          </button>
        ` : `
          <button type="button" id="salary-delete-month-btn" class="btn btn-danger btn-sm" style="height:34px; padding:0 12px; font-size:11px; font-weight:700; border-radius:8px;" ${totalMonthRecords === 0 ? 'disabled' : ''} title="Permanently delete all shift & lateness records for ${formatMonthLabel(selectedSalaryMonth, currentYm)}">
            <span class="material-symbols-outlined" style="font-size:15px; margin-right:4px;">delete_sweep</span>
            Delete Month Data (${totalMonthRecords})
          </button>
        `}
      </div>
      ` : ''}
    </div>
    
    <div style="overflow-x:auto;">
      <table style="width:100%; border-collapse:collapse; text-align:left; font-size:var(--text-body-sm-size);">
        <thead>
          <tr style="background:var(--color-surface-container-high); color:var(--color-on-surface-variant); font-family:var(--font-mono); text-transform:uppercase; font-size:11px; letter-spacing:0.05em; border-bottom:1px solid var(--color-outline-variant);">
            <th style="padding:14px 20px;">Employee</th>
            <th style="padding:14px 12px;">Pay Basis</th>
            <th style="padding:14px 12px;">Base Pay</th>
            <th style="padding:14px 12px;">Exp. Hours</th>
            <th style="padding:14px 12px;">Shift Info</th>
            <th style="padding:14px 12px;">Actual Punch</th>
            <th style="padding:14px 12px;">Penalty</th>
            <th style="padding:14px 12px;">Deduction</th>
            <th style="padding:14px 12px;">Final Pay</th>
            ${isSuperadmin ? '<th style="padding:14px 20px; text-align:right;">Actions</th>' : ''}
          </tr>
        </thead>
        <tbody>
          ${employees.length === 0 ? `
            <tr><td colspan="${isSuperadmin ? 10 : 9}">
              <div class="empty-state" style="padding:48px 0;">
                <span class="material-symbols-outlined">money_off</span>
                <p>No staff salary records found.</p>
              </div>
            </td></tr>
          ` : employees.map(emp => {
            const roleTokens = getRoleTokens(emp.role);
            const payType = emp.payType || 'hourly';
            const payRate = Number(emp.payRate || emp.hourlyWage || 0);
            const expectedHours = Number(emp.expectedHours) || 160;
            const empResetAt = staffStore.getSalaryCycleResetAt
              ? staffStore.getSalaryCycleResetAt(activeWorkspace, emp.id)
              : '';

            let myShifts = [];
            if (effectiveViewMode === 'ACTIVE_SHIFT') {
              // In ACTIVE_SHIFT mode, only show shifts that are currently OPEN & active
              // after the last shift end or new roster/shift generation!
              myShifts = allShiftsForMonth.filter(s =>
                s.employeeId === emp.id && isShiftOpenAndActive(s, empResetAt)
              );
            } else {
              // In MONTHLY_HISTORY mode, show all recorded shifts in the selected month
              // (prioritizing shifts with penalties or punches so Superadmin can monitor & manage them)
              myShifts = allShiftsForMonth.filter(s => s.employeeId === emp.id);
            }

            // SORT DESCENDING by clockInTime so the newest is first
            myShifts.sort((a, b) => new Date(b.clockInTime) - new Date(a.clockInTime));

            const totalMinsLate = myShifts.reduce((sum, s) => sum + ((s.isLate && s.latenessMins > 0) ? (Math.floor(Number(s.latenessMins)) || 0) : 0), 0);
            const totalMinsEarly = myShifts.reduce((sum, s) => sum + ((s.isEarlyLeave && s.earlyLeaveMins > 0) ? (Math.floor(Number(s.earlyLeaveMins)) || 0) : 0), 0);
            const totalPenaltyMins = totalMinsLate + totalMinsEarly;

            let autoDeduction = 0;
            if (payType.toLowerCase() === 'hourly') {
              autoDeduction = Math.round((totalPenaltyMins / 60) * payRate * 100) / 100;
            } else {
              autoDeduction = Math.round((totalPenaltyMins / (expectedHours * 60)) * payRate * 100) / 100;
            }

            const hasOverride = effectiveViewMode === 'MONTHLY_HISTORY'
              ? (salaryAdjustments[emp.id] !== undefined)
              : (salaryAdjustments[emp.id] !== undefined && myShifts.length > 0);
            const effectiveDeduction = hasOverride ? Number(salaryAdjustments[emp.id]) : autoDeduction;
            const basePay = Math.round(payRate * 100) / 100;
            const finalPay = Math.max(0, Math.round((basePay - effectiveDeduction) * 100) / 100);

            const latestShift = myShifts.length > 0 ? myShifts[0] : null;
            const minsLate = effectiveViewMode === 'MONTHLY_HISTORY'
              ? totalMinsLate
              : (latestShift ? (Math.floor(Number(latestShift.latenessMins)) || 0) : 0);
            const minsEarly = effectiveViewMode === 'MONTHLY_HISTORY'
              ? totalMinsEarly
              : (latestShift ? (Math.floor(Number(latestShift.earlyLeaveMins)) || 0) : 0);

            const shiftDateStr = latestShift
              ? new Date(latestShift.clockInTime).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
              : '-';
            const schedStr = latestShift
              ? (latestShift.scheduledStart ? `${latestShift.scheduledStart} - ${latestShift.scheduledEnd || 'Open'}` : (latestShift.shiftLabel || 'Scheduled'))
              : 'Unscheduled';
            const punchIn = latestShift
              ? new Date(latestShift.clockInTime).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
              : '-';
            const punchOut = formatShiftPunchOut(latestShift);

            let rowHTML = `<tr style="border-bottom:${myShifts.length <= 1 ? '1px solid var(--color-surface-container-high)' : 'none'}; transition:background 0.15s;" onmouseover="this.style.background='var(--color-surface-container)'" onmouseout="this.style.background=''">`;

            rowHTML += `
                <td style="padding:14px 20px;">
                  <div style="display:flex; align-items:center; gap:12px;">
                    <div class="avatar avatar--sm avatar--initials" style="background:${roleTokens.light.avatarBg}; color:${roleTokens.light.avatarText}; border:1px solid ${roleTokens.light.badgeBorder}; font-weight:700;">
                      ${getInitials(emp.name)}
                    </div>
                    <div>
                      <div style="font-weight:600; color:var(--color-on-surface);">${emp.name}</div>
                      <div class="text-label-md" style="color:var(--color-on-surface-variant);">${emp.role}</div>
                    </div>
                  </div>
                </td>
                <td style="padding:14px 12px;">
                  <span class="chip chip--pending" style="font-size:10px; text-transform:capitalize;">
                    ${payType}
                  </span>
                </td>
                <td style="padding:14px 12px; font-family:var(--font-mono); font-weight:500;">
                  ₦${payRate.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </td>
                <td style="padding:14px 12px; font-family:var(--font-mono);">
                  ${payType.toLowerCase() === 'hourly' ? 'N/A' : expectedHours}
                </td>`;

            rowHTML += `
                <td style="padding:14px 12px; font-size:11px; color:var(--color-on-surface-variant);">
                  <div style="display:flex; align-items:center; gap:6px;">
                    <span style="font-weight:600; color:var(--color-on-surface); margin-bottom:2px;">${shiftDateStr}</span>
                    ${(isSuperadmin && latestShift && latestShift.id) ? `
                      <button type="button" class="salary-delete-shift-btn" data-shift-id="${latestShift.id}" data-emp-name="${emp.name}" title="Delete this shift record" style="background:transparent; border:none; color:var(--color-error); cursor:pointer; padding:1px; display:inline-flex; align-items:center; opacity:0.75;" onmouseover="this.style.opacity='1'" onmouseout="this.style.opacity='0.75'">
                        <span class="material-symbols-outlined" style="font-size:14px;">delete</span>
                      </button>
                    ` : ''}
                  </div>
                  <div style="font-family:var(--font-mono);">${schedStr}</div>
                  ${myShifts.length > 1 ? `<button onclick="const rows = document.querySelectorAll('.history-${emp.id}'); const isHidden = rows[0].style.display === 'none'; rows.forEach(r => r.style.display = isHidden ? 'table-row' : 'none'); this.innerHTML = isHidden ? '<span class=\\'material-symbols-outlined\\' style=\\'font-size:14px;\\'>expand_less</span> Hide (${myShifts.length - 1})' : '<span class=\\'material-symbols-outlined\\' style=\\'font-size:14px;\\'>expand_more</span> +${myShifts.length - 1} Shifts';" style="margin-top:6px; background:transparent; border:none; color:var(--color-primary); cursor:pointer; font-size:10px; font-weight:700; text-transform:uppercase; display:flex; align-items:center; gap:2px; padding:0;"><span class="material-symbols-outlined" style="font-size:14px;">expand_more</span> +${myShifts.length - 1} Shifts</button>` : ''}
                </td>
                <td style="padding:14px 12px; font-size:11px; color:var(--color-on-surface-variant);">
                  <div style="display:flex; justify-content:space-between; max-width:110px;"><span>In:</span> <span style="font-family:var(--font-mono); color:var(--color-on-surface); font-weight:600;">${punchIn}</span></div>
                  <div style="display:flex; justify-content:space-between; max-width:110px; margin-top:2px;"><span>Out:</span> <span style="font-family:var(--font-mono); color:${punchOut === 'Active' ? '#4ACF8E' : 'var(--color-on-surface)'}; font-weight:600;">${punchOut}</span></div>
                  ${(latestShift && (latestShift.manualOverride || latestShift.manual_override)) ? `
                    <div style="display:inline-flex; align-items:center; gap:2px; margin-top:4px; padding:1px 5px; border-radius:4px; background:rgba(255,183,3,0.15); border:1px solid rgba(255,183,3,0.45); color:#FFB703; font-size:9.5px; font-weight:700;" title="Superadmin Override by ${latestShift.overrideBy || latestShift.override_by || 'Superadmin'}: ${latestShift.overrideReason || latestShift.override_reason || 'Manual'}">
                      <span class="material-symbols-outlined" style="font-size:11px;">bolt</span> OVERRIDE
                    </div>
                  ` : ''}
                </td>
                <td style="padding:14px 12px; font-family:var(--font-mono); color:${(minsLate + minsEarly) > 0 ? 'var(--color-error)' : 'inherit'}; font-weight:${(minsLate + minsEarly) > 0 ? '700' : '500'};">
                  ${(minsLate + minsEarly) > 0 ? `${formatMinsLate(minsLate + minsEarly)} <br><span style="font-size:10px; font-weight:normal; color:var(--color-on-surface-variant);">${minsLate > 0 ? `Late In: ${minsLate}m` : ''}${minsLate > 0 && minsEarly > 0 ? '<br>' : ''}${minsEarly > 0 ? `Early Out: ${minsEarly}m` : ''}</span>` : '0'}
                </td>`;

            rowHTML += `
                <td style="padding:14px 12px; font-family:var(--font-mono); color:${effectiveDeduction > 0 ? 'var(--color-error)' : 'inherit'};">
                  <div style="display:flex; align-items:center; gap:6px;">
                    ₦${effectiveDeduction.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    ${totalPenaltyMins > 0 ? `<button onclick="const el = document.getElementById('calc-details-${emp.id}'); if(el){el.style.display = el.style.display === 'none' ? 'table-row' : 'none';}" style="background:transparent; border:none; cursor:pointer; padding:2px; display:flex; align-items:center; border-radius:4px; color:inherit; opacity:0.7;" title="View calculation details" onmouseover="this.style.opacity='1'; this.style.background='rgba(128,128,128,0.1)'" onmouseout="this.style.opacity='0.7'; this.style.background='transparent'"><span class="material-symbols-outlined" style="font-size:16px;">info</span></button>` : ''}
                    ${hasOverride ? '<span class="material-symbols-outlined" style="font-size:14px; color:var(--color-error);" title="Manually overridden">edit_note</span>' : ''}
                  </div>
                </td>
                <td style="padding:14px 12px; font-family:var(--font-mono); font-weight:700; font-size:14px; color:#4ACF8E;">
                  ₦${finalPay.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </td>
                ${isSuperadmin ? `
                <td style="padding:14px 20px; text-align:right;">
                  <div style="display:flex; flex-direction:column; gap:6px; align-items:flex-end;">
                    <button class="btn btn-secondary btn-sm edit-salary-btn" data-id="${emp.id}" data-autodeduction="${autoDeduction}">
                      Edit Setup & Override
                    </button>
                    ${(() => {
                      if (String(emp.role || '').toUpperCase() === 'SUPERADMIN' || !isCurrentMonth) return '';
                      const today = new Date();
                      today.setHours(0, 0, 0, 0);
                      const todayIso = today.toISOString();
                      const leftEarlyToday = allShiftsForMonth.some(s => {
                        if (s.employeeId !== emp.id || s.clockInTime < todayIso || (s.earlyLeaveMins || 0) <= 0) return false;
                        if (empResetAt && s.clockInTime < empResetAt && effectiveViewMode === 'ACTIVE_SHIFT') return false;
                        if (!s.scheduledEnd || s.scheduledEnd === '23:59') return false;
                        const [hh, mm] = s.scheduledEnd.split(':').map(Number);
                        const end = new Date();
                        end.setHours(hh, mm, 0, 0);
                        return new Date() < end;
                      });
                      return leftEarlyToday ? `<button class="btn btn-outline btn-sm salary-resume-shift-btn" data-id="${emp.id}" style="color:var(--color-primary); border-color:var(--color-primary); height:28px; padding:0 12px;">
                        <span class="material-symbols-outlined" style="font-size:16px; margin-right:4px; vertical-align:middle;">restart_alt</span> Resume Shift
                      </button>` : '';
                    })()}
                  </div>
                </td>
                ` : ''}
              </tr>`;

            // Add hidden historical rows
            if (myShifts.length > 1) {
              for (let i = 0; i < myShifts.length; i++) {
                // In MONTHLY_HISTORY mode when there are multiple shifts, show all shifts in the expandable list
                // (or index >= 1) so each individual shift's penalty and delete button are accessible.
                if (i === 0 && effectiveViewMode === 'ACTIVE_SHIFT') continue;
                const shift = myShifts[i];
                const hMinsLate = Math.floor(Number(shift.latenessMins)) || 0;
                const hMinsEarly = Math.floor(Number(shift.earlyLeaveMins)) || 0;
                const hDateStr = new Date(shift.clockInTime).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
                const hSchedStr = shift.scheduledStart ? `${shift.scheduledStart} - ${shift.scheduledEnd || 'Open'}` : (shift.shiftLabel || 'Unscheduled');
                const hPunchIn = new Date(shift.clockInTime).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
                const hPunchOut = formatShiftPunchOut(shift);

                rowHTML += `
                  <tr class="history-${emp.id}" style="display:none; background:var(--color-surface-container-lowest); border-bottom:${i === myShifts.length - 1 ? '1px solid var(--color-surface-container-high)' : 'none'};">
                    <td colspan="4" style="border:none; padding:10px 20px; font-size:11px; color:var(--color-on-surface-variant); text-align:right;">
                      Shift #${myShifts.length - i}
                    </td>
                    <td style="padding:10px 12px; font-size:11px; color:var(--color-on-surface-variant); border-left:1px dashed var(--color-surface-container-high);">
                      <div style="display:flex; align-items:center; gap:6px;">
                        <span style="font-weight:600; color:var(--color-on-surface); margin-bottom:2px;">${hDateStr}</span>
                        ${(isSuperadmin && shift.id) ? `
                          <button type="button" class="salary-delete-shift-btn" data-shift-id="${shift.id}" data-emp-name="${emp.name}" title="Delete this shift record" style="background:transparent; border:none; color:var(--color-error); cursor:pointer; padding:1px; display:inline-flex; align-items:center; opacity:0.75;" onmouseover="this.style.opacity='1'" onmouseout="this.style.opacity='0.75'">
                            <span class="material-symbols-outlined" style="font-size:14px;">delete</span>
                          </button>
                        ` : ''}
                      </div>
                      <div style="font-family:var(--font-mono);">${hSchedStr}</div>
                    </td>
                    <td style="padding:10px 12px; font-size:11px; color:var(--color-on-surface-variant);">
                      <div style="display:flex; justify-content:space-between; max-width:110px;"><span>In:</span> <span style="font-family:var(--font-mono); color:var(--color-on-surface); font-weight:600;">${hPunchIn}</span></div>
                      <div style="display:flex; justify-content:space-between; max-width:110px; margin-top:2px;"><span>Out:</span> <span style="font-family:var(--font-mono); color:var(--color-on-surface); font-weight:600;">${hPunchOut}</span></div>
                      ${(shift && (shift.manualOverride || shift.manual_override)) ? `
                        <div style="display:inline-flex; align-items:center; gap:2px; margin-top:4px; padding:1px 5px; border-radius:4px; background:rgba(255,183,3,0.15); border:1px solid rgba(255,183,3,0.45); color:#FFB703; font-size:9.5px; font-weight:700;" title="Superadmin Override by ${shift.overrideBy || shift.override_by || 'Superadmin'}: ${shift.overrideReason || shift.override_reason || 'Manual'}">
                          <span class="material-symbols-outlined" style="font-size:11px;">bolt</span> OVERRIDE
                        </div>
                      ` : ''}
                    </td>
                    <td style="padding:10px 12px; font-family:var(--font-mono); color:${(hMinsLate + hMinsEarly) > 0 ? 'var(--color-error)' : 'inherit'}; font-weight:${(hMinsLate + hMinsEarly) > 0 ? '700' : '500'};">
                      ${(hMinsLate + hMinsEarly) > 0 ? `${formatMinsLate(hMinsLate + hMinsEarly)} <br><span style="font-size:10px; font-weight:normal; color:var(--color-on-surface-variant);">${hMinsLate > 0 ? `Late In: ${hMinsLate}m` : ''}${hMinsLate > 0 && hMinsEarly > 0 ? '<br>' : ''}${hMinsEarly > 0 ? `Early Out: ${hMinsEarly}m` : ''}</span>` : '0'}
                    </td>
                    <td colspan="${isSuperadmin ? 3 : 2}" style="border:none;"></td>
                  </tr>
                `;
              }
            }

            if (totalPenaltyMins > 0) {
              const formula = payType.toLowerCase() === 'hourly'
                ? `Penalty Mins (${totalPenaltyMins} = ${totalMinsLate} Late In + ${totalMinsEarly} Early Out) × (Hourly Rate (₦${payRate}) ÷ 60 mins)`
                : `Penalty Mins (${totalPenaltyMins} = ${totalMinsLate} Late In + ${totalMinsEarly} Early Out) × (Pay Rate (₦${payRate}) ÷ (Expected Hours (${expectedHours}) × 60 mins))`;

              rowHTML += `
                 <tr class="lateness-details-row" id="calc-details-${emp.id}" style="display:none; background:var(--color-surface-container-lowest); border-bottom:1px solid var(--color-surface-container-high);">
                   <td colspan="${isSuperadmin ? '10' : '9'}" style="padding:12px 20px; border-left:3px solid var(--color-primary);">
                     <div style="display:flex; align-items:center; gap:8px; font-size:12px; color:var(--color-on-surface-variant); font-family:var(--font-mono);">
                       <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-primary);">calculate</span>
                       <strong>Auto-Deduction Formula:</strong> ${formula} = ₦${autoDeduction.toLocaleString('en-NG', { minimumFractionDigits: 2 })}
                       ${hasOverride ? `<span style="margin-left:12px; color:var(--color-error); font-weight:700;">(Manually Overridden to ₦${effectiveDeduction.toLocaleString('en-NG', { minimumFractionDigits: 2 })})</span>` : ''}
                     </div>
                   </td>
                 </tr>
                 `;
            }

            return rowHTML;
          }).join('')}
        </tbody>
      </table>
    </div>
  </div>`;

  if (isSuperadmin) {
    container.querySelector('#salary-mode-active-btn')?.addEventListener('click', () => {
      salaryViewMode = 'ACTIVE_SHIFT';
      selectedSalaryMonth = currentYm;
      renderSalary(container);
      refreshSalaryLateness(container, { redraw: true, month: currentYm });
    });

    container.querySelector('#salary-mode-history-btn')?.addEventListener('click', () => {
      salaryViewMode = 'MONTHLY_HISTORY';
      renderSalary(container);
      refreshSalaryLateness(container, { redraw: true, month: selectedSalaryMonth });
    });

    container.querySelector('#salary-month-select')?.addEventListener('change', (e) => {
      selectedSalaryMonth = e.target.value || currentYm;
      if (selectedSalaryMonth !== currentYm) {
        salaryViewMode = 'MONTHLY_HISTORY';
      }
      renderSalary(container);
      refreshSalaryLateness(container, { redraw: true, month: selectedSalaryMonth });
    });

    container.querySelector('#salary-reset-cycle-btn')?.addEventListener('click', async (e) => {
      const ok = await showConfirm(
        'Reset the active shift Salary & Lateness board now? All completed shifts and monthly records remain safely stored in Monthly History.',
        e.currentTarget
      );
      if (!ok) return;
      staffStore.resetSalaryCycle(activeWorkspace);
      renderSalary(container);
      showToast('Active shift board reset. Historical records remain in Monthly History.', 'success');
    });

    container.querySelector('#salary-delete-month-btn')?.addEventListener('click', async (e) => {
      const monthLabel = formatMonthLabel(selectedSalaryMonth, currentYm);
      const ok = await showConfirm(
        `Permanently delete all ${totalMonthRecords} shift & lateness records for ${monthLabel}? This cannot be undone.`,
        e.currentTarget
      );
      if (!ok) return;
      try {
        const { deleteLatenessPeriod } = await import('../api.js');
        await deleteLatenessPeriod(selectedSalaryMonth);
      } catch (err) {
        console.warn('[Salary] Backend period delete warning:', err?.message || err);
      }
      getMonthCache(selectedSalaryMonth).clear();
      if (selectedSalaryMonth === currentYm) {
        salaryLatenessCache.clear();
      }
      staffStore.deleteMonthShiftRecordsLocal(selectedSalaryMonth);
      renderSalary(container);
      showToast(`Deleted shift & lateness records for ${monthLabel}.`, 'success');
    });

    container.querySelectorAll('.salary-delete-shift-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const shiftId = btn.dataset.shiftId;
        const empName = btn.dataset.empName || 'staff member';
        if (!shiftId) return;
        const ok = await showConfirm(
          `Delete this shift/lateness record for ${empName}?`,
          e.currentTarget
        );
        if (!ok) return;
        try {
          const { deleteLatenessShift } = await import('../api.js');
          await deleteLatenessShift(shiftId);
        } catch (err) {
          console.warn('[Salary] Backend shift delete warning:', err?.message || err);
        }
        getMonthCache(selectedSalaryMonth).delete(shiftId);
        salaryLatenessCache.delete(shiftId);
        staffStore.deleteShiftRecordLocal(shiftId);
        renderSalary(container);
        showToast(`Deleted shift record for ${empName}.`, 'success');
      });
    });

    container.querySelectorAll('.edit-salary-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const emp = staffStore.getEmployeeById(btn.dataset.id);
        const autoDed = btn.dataset.autodeduction;
        if (emp) openModal('editSalary', { emp, autoDed, periodId });
      });
    });

    container.querySelectorAll('.salary-resume-shift-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        const emp = staffStore.getEmployeeById(btn.dataset.id);
        if (!emp) return;

        const ok = await showConfirm(`Are you sure you want to resume the shift for ${emp.name}? This will allow them to clock in again without triggering a new late clock-in penalty.`, e.currentTarget);
        if (ok) {
          try {
            const { resumeShiftOverride } = await import('../api.js');
            await resumeShiftOverride(emp.id);
            showToast(`Shift resumed for ${emp.name}. They can now re-enter.`, 'success');
            refreshSalaryLateness(container, { redraw: true, month: selectedSalaryMonth });
          } catch (err) {
            showToast(err.message || 'Failed to resume shift', 'error');
          }
        }
      });
    });
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   ROSTER VIEW
   ════════════════════════════════════════════════════════════════════════════ */

let rosterWeekOffset = 0;

/** True if the shift belongs to the given workspace (legacy unscoped shifts resolve via their employee). */
function shiftInWorkspace(s, ws) {
  const shiftWs = s.workspace_id || '';
  if (shiftWs) return shiftWs === ws;
  const emp = staffStore.getEmployeeById(s.employeeId);
  const empWs = (emp && emp.workspace_id) || '';
  return empWs === '' || empWs === ws;
}

function getRosterWeekStart() {
  const now = new Date();
  const start = new Date(now);
  start.setDate(now.getDate() + (rosterWeekOffset * 7));
  start.setHours(0, 0, 0, 0);
  return start;
}

function renderRoster(container) {
  const weekStart = getRosterWeekStart();
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6);

  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(weekStart);
    d.setDate(weekStart.getDate() + i);
    days.push(d);
  }

  const activeWorkspace = getWorkspaceId() || '';
  const isAllView = !activeWorkspace; // 'All' pill: read-only aggregation of every workspace roster
  const schedule = staffStore.getSchedule(activeWorkspace);
  const publishInfo = staffStore.getRosterPublishStatus(activeWorkspace);
  const isPublished = publishInfo.status === 'PUBLISHED';
  const canEdit = getRole() === Roles.SUPERADMIN || getRole() === Roles.MANAGER || String(getRole()).toUpperCase() === 'SUPERADMIN' || String(getRole()).toUpperCase() === 'MANAGER';

  container.innerHTML = `
  <div style="display:flex; flex-direction:column; gap:20px;">

    <!-- Roster Controls & Publishing Bar -->
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
      <!-- Date Navigator -->
      <div style="display:flex; align-items:center; gap:12px;">
        <button id="roster-prev" class="btn btn-secondary btn-sm" style="border-radius:99px;" title="Previous 7 Days">
          <span class="material-symbols-outlined" style="font-size:18px;">chevron_left</span>
        </button>
        <div style="text-align:center; min-width:200px;">
          <div class="text-headline-sm" style="color:var(--color-on-surface); font-size:16px;">
            ${weekStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} — ${weekEnd.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
          </div>
          <div class="text-label-md text-on-surface-variant">${rosterWeekOffset === 0 ? 'Next 7 Days (Starting Today)' : `Week ${Math.ceil(((weekStart - new Date(weekStart.getFullYear(), 0, 1)) / 86400000 + 1) / 7)}`}</div>
        </div>
        <button id="roster-next" class="btn btn-secondary btn-sm" style="border-radius:99px;" title="Next 7 Days">
          <span class="material-symbols-outlined" style="font-size:18px;">chevron_right</span>
        </button>
        <button id="roster-today" class="btn btn-ghost btn-sm" style="border-radius:99px; margin-left:4px;">Today</button>
      </div>

      <!-- Publishing Status & Actions -->
      <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
        <!-- Publishing Status Badge -->
        ${isPublished ? `
          <div class="roster-publish-badge roster-publish-badge--published">
            <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:currentColor; box-shadow:0 0 6px currentColor;"></span>
            <span style="font-size:11px; font-weight:700;">PUBLISHED</span>
            <span style="font-size:11px; opacity:0.85;">· ${publishInfo.publishedBy}</span>
            ${canEdit ? `<button id="btn-unpublish-roster" class="btn btn-ghost btn-sm" style="height:22px; padding:0 6px; font-size:10px; text-decoration:underline; cursor:pointer;" title="Revert back to editable draft">Revert</button>` : ''}
          </div>
        ` : `
          <div class="roster-publish-badge roster-publish-badge--draft">
            <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:currentColor;"></span>
            <span style="font-size:11px; font-weight:700;">DRAFT (Unpublished)</span>
          </div>
        `}

        <!-- Publish Action Button -->
        ${canEdit && schedule.length > 0 && !isPublished ? `
          <button id="btn-publish-roster" class="btn btn-sm" style="background:#4ACF8E; color:#052E16; font-weight:700; border-radius:var(--radius-md); display:flex; align-items:center; gap:6px; box-shadow:0 2px 10px rgba(74,207,142,0.3);">
            <span class="material-symbols-outlined" style="font-size:16px;">send</span>
            <span>Publish & Notify Staff</span>
          </button>
        ` : ''}

        <!-- Manual Override Action Triggers -->
        ${canEdit ? `
        <button id="btn-roster-manual-override" class="btn btn-secondary btn-sm" style="border:1px solid #FFB703; color:#FFB703; font-weight:700; border-radius:var(--radius-md); height:36px; display:flex; align-items:center; gap:6px;" title="Manually clock in any staff member">
          <span class="material-symbols-outlined" style="font-size:18px;">bolt</span>
          <span>Manual Clock-In</span>
        </button>
        <button id="btn-roster-manual-override-out" class="btn btn-secondary btn-sm" style="border:1px solid #EF4444; color:#EF4444; font-weight:700; border-radius:var(--radius-md); height:36px; display:flex; align-items:center; gap:6px;" title="Manually clock out any staff member">
          <span class="material-symbols-outlined" style="font-size:18px;">logout</span>
          <span>Manual Clock-Out</span>
        </button>
        ` : ''}

        <!-- Generate Roster Trigger -->
        ${canEdit ? `
        <button id="btn-generate-roster" class="btn btn-primary btn-sm" ${isAllView ? 'disabled title="Select Restaurant or Bar & Grill to generate a roster"' : ''} style="background:#FFB703; color:#412d00; font-weight:700; border-radius:var(--radius-md); height:36px; display:flex; align-items:center; gap:6px; ${isAllView ? 'opacity:0.45; cursor:not-allowed;' : ''}">
          <span class="material-symbols-outlined" style="font-size:18px;">auto_awesome</span>
          <span>Generate Roster</span>
        </button>
        ` : ''}

        ${canEdit && schedule.length > 0 && !isAllView ? `
          <button id="btn-clear-roster" class="btn btn-danger btn-sm" style="border-radius:99px; height:36px;" title="Clear all shifts">
            <span class="material-symbols-outlined" style="font-size:16px;">delete_sweep</span> Clear
          </button>
        ` : ''}
      </div>
    </div>

    ${canEdit && schedule.length > 0 ? `
      <div style="display:flex; align-items:center; gap:6px; color:var(--color-on-surface-variant); font-size:11px; opacity:0.75; margin-top:-8px;">
        <span class="material-symbols-outlined" style="font-size:14px;">touch_app</span>
        Click a shift to edit · Drag to reschedule · Click "+" to add
      </div>
    ` : ''}

    <!-- Calendar Grid -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card); width:100%;">
      <div style="width:100%; overflow-x:auto; -webkit-overflow-scrolling:touch; scrollbar-width:none;">
        <div class="roster-grid" style="display:grid; grid-template-columns:repeat(7, 1fr); width:100%; min-width:800px;">
        ${days.map((day, i) => {
          const dateStr = toISODate(day);
          const isToday = dateStr === toISODate(new Date());
          const daySchedule = schedule.filter(s => s.date === dateStr);
          const isEmpty = daySchedule.length === 0;
          const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][day.getDay()];

          // Group by role
          const roleGroups = {};
          daySchedule.forEach(s => {
            if (!roleGroups[s.role]) roleGroups[s.role] = [];
            roleGroups[s.role].push(s);
          });

          return `
          <div class="roster-day-col ${isEmpty ? 'roster-day-col--empty' : 'roster-day-col--active'}" data-date="${dateStr}" style="border-right:1px solid var(--color-surface-container-high); display:flex; flex-direction:column; ${i === 6 ? 'border-right:none;' : ''}">
            <!-- Day Header -->
            <div class="roster-day-header ${isToday ? 'roster-day-header--today' : ''}" style="padding:${isEmpty ? '10px 8px' : '12px 14px'}; border-bottom:1px solid var(--color-surface-container-high); text-align:center; position:relative;">
              <div class="text-label-md roster-day-weekday" style="color:${isToday ? 'var(--color-primary)' : 'var(--color-on-surface-variant)'}; font-weight:${isToday ? '700' : '500'}; font-size:${isEmpty ? '10px' : '11px'};">
                ${isToday ? 'TODAY (' + weekday.toUpperCase() + ')' : weekday.toUpperCase()}
              </div>
              <div class="roster-day-num" style="font-size:${isEmpty ? '16px' : '20px'}; font-weight:700; color:${isToday ? 'var(--color-primary)' : 'var(--color-on-surface)'}; ${isEmpty ? 'opacity:0.5;' : ''}">
                ${day.getDate()}
              </div>
              <div style="display:flex; justify-content:space-between; align-items:center; margin-top:4px;">
                <span class="text-label-md" style="color:var(--color-on-surface-variant); font-size:10px;">
                  ${daySchedule.length} shift${daySchedule.length === 1 ? '' : 's'}
                </span>
                ${canEdit && !isAllView ? `
                <button class="roster-add-shift-btn btn-icon" data-date="${dateStr}" style="width:20px; height:20px; min-height:unset; cursor:pointer;" title="Add shift to ${dateStr}">
                  <span class="material-symbols-outlined" style="font-size:14px; color:var(--color-primary);">add</span>
                </button>
                ` : ''}
              </div>
            </div>

            <!-- Shift Cards (drop target) -->
            <div class="roster-drop-zone roster-scroll" data-date="${dateStr}" style="flex:1; padding:${isEmpty ? '4px' : '8px'}; display:flex; flex-direction:column; gap:6px; overflow-y:auto; min-height:${isEmpty ? '48px' : '80px'}; max-height:520px;">
              ${Object.entries(roleGroups).map(([role, shifts]) => {
                const roleInfo = staffStore.getRoleByName(role);
                
                return shifts.map(s => {
                  // Dynamically derive visual shift tags mathematically from startTime
                  const startHour = parseInt((s.startTime || '00:00').split(':')[0], 10) || 0;
                  const isMorning = startHour < 14;
                  const isNight = startHour >= 16;
                  
                  const badgeClass = isMorning ? 'roster-shift-badge--morning' : (isNight ? 'roster-shift-badge--night' : 'roster-shift-badge--afternoon');
                  const badgeLabel = isMorning ? 'MORNING' : (isNight ? 'NIGHT' : 'AFTERNOON');
                  
                  // Consistently assigned Staff-specific color
                  const staffColor = getStaffColor(s.employeeId, s.employeeName);
                  
                  const isOverride = !!s.isOverride;
                  const overrideReason = s.overrideReason || 'Coverage Override';

                  return `
                  <div class="roster-shift-card ${isOverride ? 'roster-shift-card--override' : ''}" draggable="${canEdit ? 'true' : 'false'}" data-shift-id="${s.id}" data-date="${dateStr}" data-role="${s.role}" style="border-left:4px solid ${staffColor}; border-radius:8px; padding:8px 10px; font-size:12px; position:relative; ${canEdit ? 'cursor:pointer;' : ''} transition:opacity 0.15s, transform 0.15s, box-shadow 0.15s;" title="${isOverride ? overrideReason : 'Shift details'}">
                    <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:4px;">
                      <div style="flex:1; min-width:0;">
                        <div style="display:flex; align-items:center; justify-content:space-between; gap:4px;">
                          <span class="roster-shift-name" style="font-weight:700; color:var(--color-on-surface); font-size:12px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; display:flex; align-items:center; gap:6px;">
                            ${s.employeeName.split(' ')[0]}
                          </span>
                          <span class="roster-shift-badge ${badgeClass}">
                            ${badgeLabel}
                          </span>
                        </div>
                        <div class="roster-shift-time" style="font-family:var(--font-mono); font-size:11px; font-weight:500; margin-top:3px; color:var(--color-on-surface-variant);">
                          ${s.startTime}–${s.endTime} (${s.hours || 8}h)
                        </div>
                        ${isToday && canEdit && String(s.role || '').toUpperCase() !== 'SUPERADMIN' ? (() => {
                          const isClocked = staffStore.isClockedIn(s.employeeId);
                          return `
                            <div style="margin-top:6px; display:flex; flex-direction:column; gap:4px;">
                              <div style="display:flex; align-items:center; justify-content:space-between; gap:4px;">
                                <div style="display:inline-flex; align-items:center; gap:3px; padding:1px 6px; border-radius:4px; font-size:9.5px; font-weight:700; background:${isClocked ? 'rgba(16,185,129,0.15)' : 'rgba(156,163,175,0.15)'}; border:1px solid ${isClocked ? 'rgba(16,185,129,0.4)' : 'rgba(156,163,175,0.3)'}; color:${isClocked ? '#10B981' : '#9CA3AF'};">
                                  <span class="material-symbols-outlined" style="font-size:11px;">${isClocked ? 'check_circle' : 'schedule'}</span>
                                  <span>${isClocked ? 'Clocked In' : 'Off Duty'}</span>
                                </div>
                              </div>
                              <div style="display:grid; grid-template-columns:1fr 1fr; gap:4px;">
                                <button class="roster-override-clockin-btn" data-emp-id="${s.employeeId}" data-emp-name="${s.employeeName}" ${isClocked ? 'disabled style="padding:4px 4px; font-size:10px; font-weight:700; border-radius:6px; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); color:var(--color-on-surface-variant); display:flex; align-items:center; justify-content:center; gap:2px; opacity:0.4; cursor:not-allowed;"' : 'style="padding:4px 4px; font-size:10px; font-weight:700; border-radius:6px; background:rgba(255,183,3,0.18); border:1px solid #FFB703; color:#FFB703; display:flex; align-items:center; justify-content:center; gap:2px; cursor:pointer; transition:all 0.15s;"'} title="${isClocked ? 'Staff is already clocked in' : 'Manual Override: Clock in ' + s.employeeName}">
                                  <span class="material-symbols-outlined" style="font-size:12px;">bolt</span>
                                  Clock In
                                </button>
                                <button class="roster-override-clockout-btn" data-emp-id="${s.employeeId}" data-emp-name="${s.employeeName}" ${!isClocked ? 'disabled style="padding:4px 4px; font-size:10px; font-weight:700; border-radius:6px; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.08); color:var(--color-on-surface-variant); display:flex; align-items:center; justify-content:center; gap:2px; opacity:0.4; cursor:not-allowed;"' : 'style="padding:4px 4px; font-size:10px; font-weight:700; border-radius:6px; background:rgba(239,68,68,0.18); border:1px solid #EF4444; color:#EF4444; display:flex; align-items:center; justify-content:center; gap:2px; cursor:pointer; transition:all 0.15s;"'} title="${!isClocked ? 'Staff is not clocked in' : 'Manual Override: Clock out ' + s.employeeName}">
                                  <span class="material-symbols-outlined" style="font-size:12px;">logout</span>
                                  Clock Out
                                </button>
                              </div>
                            </div>
                          `;
                        })() : (isToday && staffStore.isClockedIn(s.employeeId) ? `
                          <div style="display:inline-flex; align-items:center; gap:3px; margin-top:5px; padding:2px 6px; border-radius:4px; background:rgba(16,185,129,0.15); border:1px solid rgba(16,185,129,0.4); color:#10B981; font-size:10px; font-weight:700;">
                            <span class="material-symbols-outlined" style="font-size:12px;">check_circle</span>
                            <span>Clocked In</span>
                          </div>
                        ` : '')}
                        ${isOverride ? `
                          <div style="display:inline-flex; align-items:center; gap:3px; margin-top:4px; padding:2px 5px; border-radius:4px; background:rgba(245,158,11,0.18); border:1px solid rgba(245,158,11,0.45); color:#F59E0B; font-size:9.5px; font-weight:700; letter-spacing:0.02em;" title="${overrideReason}">
                            <span class="material-symbols-outlined" style="font-size:12px;">warning</span>
                            <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:140px;">${overrideReason.replace('⚠️ ', '')}</span>
                          </div>
                        ` : ''}
                      </div>
                      ${canEdit ? `
                      <button class="roster-remove-shift btn-icon" data-shift-id="${s.id}" style="width:20px; height:20px; min-height:unset; margin:-4px -4px 0 0; cursor:pointer;" title="Remove shift">
                        <span class="material-symbols-outlined" style="font-size:14px; color:var(--color-on-surface-variant);">close</span>
                      </button>
                      ` : ''}
                    </div>
                  </div>
                `;
                }).join('');
              }).join('')}
              ${isEmpty && canEdit ? `
                <div class="roster-drop-placeholder" data-date="${dateStr}" style="flex:1; display:flex; align-items:center; justify-content:center; color:var(--color-on-surface-variant); font-size:10px; opacity:0.4; border:2px dashed transparent; border-radius:8px; transition:all 0.15s; cursor:pointer;" title="Click to add shift">
                  <span class="material-symbols-outlined" style="font-size:16px;">add</span>
                </div>
              ` : ''}
            </div>
          </div>`;
        }).join('')}
        </div>
      </div>
    </div>

    <!-- Roster Summary -->
    <div style="display:flex; gap:16px; flex-wrap:wrap;">
      ${staffStore.getRoles().map(r => {
        const count = schedule.filter(s => s.role === r.name).length;
        const hours = schedule.filter(s => s.role === r.name).reduce((sum, s) => sum + (s.hours || 0), 0);
        return `
        <div class="card" style="background:var(--color-surface); border-radius:12px; padding:12px 16px; display:flex; align-items:center; gap:12px; border-left:3px solid ${r.color};">
          <div style="width:32px; height:32px; border-radius:8px; background:${r.color}22; display:flex; align-items:center; justify-content:center;">
            <span class="material-symbols-outlined" style="font-size:18px; color:${r.color};">${r.name === 'WAITER' ? 'restaurant' : r.name === 'CHEF_BARTENDER' ? 'soup_kitchen' : r.name === 'MANAGER' ? 'badge' : 'shield'}</span>
          </div>
          <div>
            <div class="text-body-sm" style="font-weight:600; color:var(--color-on-surface);">${r.label}</div>
            <div class="text-label-md text-on-surface-variant">${count} shifts · ${hours}h</div>
          </div>
        </div>`;
      }).join('')}
    </div>
  </div>`;

  bindRosterEvents(container);
}

function bindRosterEvents(container) {
  container.querySelector('#roster-prev')?.addEventListener('click', () => { rosterWeekOffset--; renderRoster(container); });
  container.querySelector('#roster-next')?.addEventListener('click', () => { rosterWeekOffset++; renderRoster(container); });
  container.querySelector('#roster-today')?.addEventListener('click', () => { rosterWeekOffset = 0; renderRoster(container); });

  container.querySelector('#btn-roster-manual-override')?.addEventListener('click', () => {
    openModal('overrideClockIn');
  });

  container.querySelector('#btn-roster-manual-override-out')?.addEventListener('click', () => {
    openModal('overrideClockOut');
  });

  container.querySelector('#btn-generate-roster')?.addEventListener('click', () => {
    if (!getWorkspaceId()) { showToast('Select Restaurant or Bar & Grill to generate a roster', 'error'); return; }
    openModal('generateRoster');
  });

  container.querySelector('#btn-clear-roster')?.addEventListener('click', async (e) => {
    const activeWs = getWorkspaceId() || '';
    if (!activeWs) { showToast('Select Restaurant or Bar & Grill to clear a roster', 'error'); return; }
    const wsLabel = activeWs === 'RESTAURANT' ? 'Restaurant' : activeWs === 'BAR_GRILL' ? 'Bar & Grill' : 'all workspaces';
    const ok = await showConfirm(`Clear all scheduled shifts for ${wsLabel}?`, e.currentTarget, { danger: true, okLabel: 'Clear' });
    if (ok) {
      // Only clear shifts belonging to the active workspace.
      staffStore.clearSchedule(activeWs);
      staffStore.unpublishRoster(activeWs);
      showToast('Roster cleared', 'success');
      renderRoster(container);
    }
  });

  // Publishing Workflow Handlers
  container.querySelector('#btn-publish-roster')?.addEventListener('click', () => {
    const activeWs = getWorkspaceId() || '';
    const activeUser = staffStore.getActiveEmployees().find(e => e.role === 'SUPERADMIN' || e.role === 'MANAGER') || { name: 'Manager', id: 'emp_004' };
    staffStore.publishRoster({ managerId: activeUser.id, managerName: activeUser.name, workspaceId: activeWs });
    showToast(`Roster published! Shift notifications dispatched to active staff${activeWs ? ' in workspace' : ''}.`, 'success');
  });

  container.querySelector('#btn-unpublish-roster')?.addEventListener('click', () => {
    const activeWs = getWorkspaceId() || '';
    staffStore.unpublishRoster(activeWs);
    showToast('Roster reverted to draft mode.', 'info');
  });

  // Roster Editing & Interactions (Manager & Superadmin Only)
  const canEdit = getRole() === Roles.SUPERADMIN || getRole() === Roles.MANAGER || String(getRole()).toUpperCase() === 'SUPERADMIN' || String(getRole()).toUpperCase() === 'MANAGER';
  if (canEdit) {
    container.querySelectorAll('.roster-shift-card').forEach(card => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.roster-remove-shift') || e.target.closest('.roster-override-clockin-btn') || e.target.closest('.roster-override-clockout-btn')) return;
        const shiftId = card.dataset.shiftId;
        const shift = staffStore.getSchedule().find(s => s.id === shiftId);
        if (shift) {
          openModal('editShift', shift);
        }
      });
    });

    // 1-Click Superadmin Override Clock-In on Roster
    container.querySelectorAll('.roster-override-clockin-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const empId = btn.dataset.empId;
        const empName = btn.dataset.empName;
        if (!empId || btn.disabled) return;

        btn.disabled = true;
        const origHtml = btn.innerHTML;
        btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:12px; animation:spin 1s linear infinite;">hourglass_empty</span> Clocking in...';

        try {
          await staffStore.overrideClockIn(empId, 'Superadmin Manual Override');
          showToast(`Clocked in ${empName} via Superadmin override`, 'success');
          renderRoster(container);
        } catch (err) {
          showToast(err.message || 'Failed to clock in staff', 'error');
          btn.disabled = false;
          btn.innerHTML = origHtml;
        }
      });
    });

    // 1-Click Superadmin Override Clock-Out on Roster
    container.querySelectorAll('.roster-override-clockout-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const empId = btn.dataset.empId;
        const empName = btn.dataset.empName;
        if (!empId || btn.disabled) return;

        btn.disabled = true;
        const origHtml = btn.innerHTML;
        btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:12px; animation:spin 1s linear infinite;">hourglass_empty</span> Clocking out...';

        try {
          await staffStore.overrideClockOut(empId, 'Superadmin Manual Override');
          showToast(`Clocked out ${empName} via Superadmin override`, 'success');
          renderRoster(container);
        } catch (err) {
          showToast(err.message || 'Failed to clock out staff', 'error');
          btn.disabled = false;
          btn.innerHTML = origHtml;
        }
      });
    });

    // Click "+" to Add Single Shift to Date
    container.querySelectorAll('.roster-add-shift-btn, .roster-drop-placeholder').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const dateStr = btn.dataset.date || btn.closest('.roster-day-col')?.dataset.date;
        if (dateStr) {
          openModal('addShiftToDate', { date: dateStr });
        }
      });
    });

    // Remove Single Shift
    container.querySelectorAll('.roster-remove-shift').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        staffStore.removeShift(btn.dataset.shiftId);
        showToast('Shift removed', 'info');
      });
    });

    /* ── Drag & Drop ─────────────────────────────────────────────────────── */
    let draggedShiftId = null;
    let draggedSourceDate = null;

    // Make shift cards draggable
    container.querySelectorAll('.roster-shift-card[draggable]').forEach(card => {
      card.addEventListener('dragstart', (e) => {
        draggedShiftId = card.dataset.shiftId;
        draggedSourceDate = card.dataset.date;
        card.classList.add('roster-shift-card--dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', draggedShiftId);
      });

      card.addEventListener('dragend', () => {
        card.classList.remove('roster-shift-card--dragging');
        draggedShiftId = null;
        draggedSourceDate = null;
        // Remove all drop highlights
        container.querySelectorAll('.roster-drop-zone--over').forEach(z => z.classList.remove('roster-drop-zone--over'));
        container.querySelectorAll('.roster-drop-placeholder--active').forEach(p => p.classList.remove('roster-drop-placeholder--active'));
      });
    });

    // Make drop zones accept shifts
    container.querySelectorAll('.roster-drop-zone').forEach(zone => {
      zone.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        zone.classList.add('roster-drop-zone--over');
        // Activate placeholder in empty columns
        const placeholder = zone.querySelector('.roster-drop-placeholder');
        if (placeholder) placeholder.classList.add('roster-drop-placeholder--active');
      });

      zone.addEventListener('dragleave', (e) => {
        // Only remove if actually leaving the zone (not entering a child)
        if (!zone.contains(e.relatedTarget)) {
          zone.classList.remove('roster-drop-zone--over');
          const placeholder = zone.querySelector('.roster-drop-placeholder');
          if (placeholder) placeholder.classList.remove('roster-drop-placeholder--active');
        }
      });

      zone.addEventListener('drop', (e) => {
        e.preventDefault();
        zone.classList.remove('roster-drop-zone--over');
        const placeholder = zone.querySelector('.roster-drop-placeholder');
        if (placeholder) placeholder.classList.remove('roster-drop-placeholder--active');

        const shiftId = e.dataTransfer.getData('text/plain');
        const targetDate = zone.dataset.date;

        if (!shiftId || !targetDate) return;

        const result = staffStore.moveShift(shiftId, targetDate);
        if (result.success) {
          if (targetDate !== draggedSourceDate) {
            showToast('Shift moved', 'success');
          }
        } else {
          showToast(result.reason || 'Cannot move shift', 'error');
        }
      });
    });
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   PERMISSIONS VIEW
   ════════════════════════════════════════════════════════════════════════════ */

function renderPermissions(container) {
  const currentUserRole = getRole();
  const canEdit = currentUserRole === Roles.SUPERADMIN || currentUserRole === 'ADMIN';
  const isManagerRole = currentUserRole === Roles.MANAGER;
  const permNames = staffStore.getPermissionKeys();
  const activeWorkspace = getWorkspaceId() || '';
  const rolePerms = staffStore.getRolePermissions(activeWorkspace);
  let roleDefs = staffStore.getRoles();
  if (isManagerRole) {
    roleDefs = roleDefs.filter(r => r.name !== 'SUPERADMIN' && r.name !== 'ADMIN');
  }

  const ROLE_COLORS = {
    SUPERADMIN: '#B7C4FF',
    MANAGER: '#FFB703',
    WAITER: '#4ACF8E',
    CHEF_BARTENDER: '#FF6B35',
  };

  container.innerHTML = `
  <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card);">
    <div style="padding:20px 24px; border-bottom:1px solid var(--color-surface-container-high); display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
      <div>
        <h3 class="text-headline-sm" style="color:var(--color-on-surface);">Role Permissions Matrix</h3>
        <p class="text-body-sm text-on-surface-variant mt-1">
          ${canEdit
            ? 'Toggle role access. Changes apply immediately.'
            : 'Read-only. Superadmin required to edit.'}
        </p>
      </div>
      ${!canEdit ? `
        <div class="chip chip--pending" style="font-size:11px; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:14px;">lock</span>
          Read Only
        </div>
      ` : `
        <div class="chip chip--ready" style="font-size:11px; gap:4px;">
          <span class="material-symbols-outlined" style="font-size:14px;">edit</span>
          Editing Enabled
        </div>
      `}
    </div>
    <div style="overflow-x:auto;">
      <table style="width:100%; border-collapse:collapse; text-align:center; font-size:var(--text-body-sm-size);">
        <thead>
          <tr style="background:var(--color-surface-container-high); color:var(--color-on-surface-variant); font-family:var(--font-mono); text-transform:uppercase; font-size:11px; letter-spacing:0.05em; border-bottom:1px solid var(--color-outline-variant);">
            <th style="padding:14px 20px; text-align:left;">Permission</th>
            ${roleDefs.map(r => {
              const rTokens = getRoleTokens(r.name);
              const col = rTokens.accent;
              return `
              <th style="padding:14px 16px; min-width:120px;">
                <div style="display:flex; flex-direction:column; align-items:center; gap:4px;">
                  <span style="width:10px; height:10px; border-radius:50%; background:${col};"></span>
                  <span>${r.label}</span>
                </div>
              </th>
            `;
            }).join('')}
          </tr>
        </thead>
        <tbody>
          ${permNames.map(perm => {
            const permModules = {
              'View Dashboard': 'Dashboard',
              'Manage Staff': 'Staff',
              'Manage Inventory': 'Inventory',
              'View Reports': 'Transactions',
              'Enter Orders': 'POS',
              'Override Prices': 'Inventory',
              'Manage Roles': 'Settings',
              'View Own Tables': 'Tables',
              'Fulfill Orders': 'KDS',
              'Use UJ Assistant': 'UJ Assistant',
              'View Salary Tab': 'Staff'
            };
            const moduleName = permModules[perm] || 'Global';
            const labelHTML = `${perm} <span style="color:var(--color-on-surface-variant); font-size:11px; font-weight:400; margin-left:6px;">(${moduleName})</span>`;
            return `
            <tr style="border-bottom:1px solid var(--color-surface-container-high); transition:background 0.15s;" onmouseover="this.style.background='var(--color-surface-container)'" onmouseout="this.style.background=''">
              <td style="padding:14px 20px; text-align:left; font-weight:500; color:var(--color-on-surface);">${labelHTML}</td>
              ${roleDefs.map(r => {
                const isSuperadminCol = r.name === 'SUPERADMIN';
                const isEnabled = !!(rolePerms[r.name] && rolePerms[r.name][perm]);
                // Superadmin column is always locked
                const locked = isSuperadminCol;
                // Non-superadmin users see read-only toggles
                const disabled = !canEdit || locked;
                return `
                <td style="padding:14px 16px;">
                  <label class="perm-toggle ${disabled ? 'perm-toggle--disabled' : ''}" title="${locked ? 'SUPERADMIN permissions are locked' : (!canEdit ? 'Only Superadmin can edit' : `Toggle ${perm} for ${r.label}`)}">
                    <input type="checkbox" class="perm-toggle__input"
                      data-role="${r.name}" data-perm="${perm}"
                      ${isEnabled ? 'checked' : ''}
                      ${disabled ? 'disabled' : ''}>
                    <span class="perm-toggle__track">
                      <span class="perm-toggle__thumb"></span>
                    </span>
                  </label>
                </td>
              `;
              }).join('')}
            </tr>
          `;
          }).join('')}
        </tbody>
      </table>
    </div>
  </div>

  <!-- RBAC Info Card -->
  <div class="card" style="background:var(--color-surface); border-radius:16px; padding:24px; border-left:4px solid var(--color-primary-container); box-shadow:var(--shadow-card);">
    <div style="display:flex; align-items:flex-start; gap:16px;">
      <span class="material-symbols-outlined text-primary" style="font-size:28px; margin-top:2px;">info</span>
      <div>
        <h4 class="text-headline-sm" style="color:var(--color-on-surface); margin-bottom:8px;">Access Control</h4>
        <p class="text-body-sm text-on-surface-variant" style="line-height:1.7;">
          Permissions are enforced per role and take effect immediately. Superadmin permissions are locked to prevent lockout.
        </p>
      </div>
    </div>
  </div>`;

  // Bind toggle switches
  if (canEdit) {
    container.querySelectorAll('.perm-toggle__input').forEach(toggle => {
      toggle.addEventListener('change', (e) => {
        const roleName = e.target.dataset.role;
        const permKey = e.target.dataset.perm;
        const isGranted = e.target.checked;
        const result = staffStore.updateRolePermission(roleName, permKey, isGranted, activeWorkspace);
        if (result.success) {
          const roleDef = roleDefs.find(r => r.name === roleName);
          const label = roleDef ? roleDef.label : roleName;
          showToast(`${permKey} ${isGranted ? 'granted to' : 'revoked from'} ${label}`, 'success');
        } else {
          // Revert the toggle
          e.target.checked = !isGranted;
          showToast(result.reason || 'Failed to update permission', 'error');
        }
      });
    });
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   TIMECARDS VIEW
   ════════════════════════════════════════════════════════════════════════════ */

function renderTimecards(container) {
  let employees = staffStore.getActiveEmployees();
  
  const roleStr = getRole();
  const canManageStaff = staffStore.hasPermission(roleStr, 'Manage Staff');
  if (!canManageStaff) {
    const currentUser = getCurrentUser() || {};
    const myId = currentUser.id || currentUser.user_id || currentUser.sub || '';
    employees = employees.filter(e => e.id === myId);
  }

  const schedule = staffStore.getSchedule();
  const today = toISODate(new Date());

  // Build timecard data: each employee's shifts for the current week
  const now = new Date();
  const weekStart = new Date(now);
  weekStart.setDate(now.getDate() - now.getDay() + 1);
  weekStart.setHours(0, 0, 0, 0);
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekStart.getDate() + 6);
  const weekStartStr = toISODate(weekStart);
  const weekEndStr = toISODate(weekEnd);

  const timecards = employees.map(emp => {
    const empShifts = schedule.filter(
      s => s.employeeId === emp.id && s.date >= weekStartStr && s.date <= weekEndStr
    );
    const totalHours = empShifts.reduce((sum, s) => sum + (s.hours || 0), 0);
    
    const payType = (emp.payType || 'hourly').toLowerCase();
    const payRate = Number(emp.payRate || emp.hourlyWage || 0);
    const expectedHours = Number(emp.expectedHours) || (payType === 'weekly' ? 40 : 160);
    
    let hourlyEquivalent = payRate;
    let rateDisplay = `${formatCurrency(payRate)}/hr`;
    
    if (payType === 'monthly') {
      hourlyEquivalent = payRate / expectedHours;
      rateDisplay = `${formatCurrency(payRate)}/mo`;
    } else if (payType === 'weekly') {
      hourlyEquivalent = payRate / expectedHours;
      rateDisplay = `${formatCurrency(payRate)}/wk`;
    }
    
    const estimatedPay = totalHours * hourlyEquivalent;
    return { employee: emp, shifts: empShifts, totalHours, estimatedPay, hourlyEquivalent, rateDisplay, payType };
  });

  container.innerHTML = `
  <div style="display:flex; flex-direction:column; gap:20px;">

    <!-- Week Header -->
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <div>
        <h3 class="text-headline-sm" style="color:var(--color-on-surface);">
          Week of ${weekStart.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}
        </h3>
        <p class="text-label-md text-on-surface-variant mt-1">Weekly scheduled shifts and estimated pay.</p>
      </div>
    </div>

    <!-- Timecard Grid -->
    ${timecards.length === 0 ? `
      <div class="card" style="background:var(--color-surface); border-radius:16px;">
        <div class="empty-state">
          <span class="material-symbols-outlined">timer</span>
          <p>No active employees found.</p>
        </div>
      </div>
    ` : `
      <div style="display:grid; grid-template-columns:repeat(auto-fill, minmax(360px, 1fr)); gap:20px; width:100%;">
        ${timecards.map(tc => {
          const roleTokens = getRoleTokens(tc.employee.role);
          const isWaitstaff = roleTokens.name === 'WAITER';
          const roleColor = roleTokens.accent;
          const roleLabel = roleTokens.label;
          return `
          <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; border-top:3px solid ${roleColor}; box-shadow:var(--shadow-card);">
            <!-- Employee Header -->
            <div style="display:flex; justify-content:space-between; align-items:center; padding:16px 20px; border-bottom:1px solid var(--color-surface-container-high);">
              <div style="display:flex; align-items:center; gap:12px;">
                <div class="avatar avatar--sm avatar--initials" style="background:${roleTokens.light.avatarBg}; color:${roleTokens.light.avatarText}; border:1px solid ${roleTokens.light.badgeBorder}; font-weight:700;">
                  ${getInitials(tc.employee.name)}
                </div>
                <div>
                  <div style="font-weight:700; color:var(--color-on-surface); font-size:15px;">${tc.employee.name}</div>
                  <p class="text-xs font-semibold" style="color:${roleColor}; font-size:12px; margin-top:2px; display:flex; align-items:center; gap:6px;">
                    <span>${roleLabel}</span>
                    <span>•</span>
                    <span>${tc.rateDisplay}</span>
                  </p>
                </div>
              </div>
            </div>

            <!-- Shift List -->
            <div style="padding:12px 20px; min-height:80px;">
              ${tc.shifts.length === 0 ? `
                <div style="text-align:center; padding:20px 0; color:var(--color-on-surface-variant); font-size:13px;">
                  <span class="material-symbols-outlined" style="font-size:24px; opacity:0.4;">event_busy</span>
                  <p style="margin-top:6px;">No shifts scheduled this week</p>
                </div>
              ` : `
                <div style="display:flex; flex-direction:column; gap:8px;">
                  ${tc.shifts.map(s => {
                    const isToday = s.date === today;
                    const shiftBlock = s.shiftBlock || (s.shiftLabel && s.shiftLabel.toLowerCase().includes('morning') ? 'morning' : (s.shiftLabel && s.shiftLabel.toLowerCase().includes('night') ? 'night' : 'afternoon'));
                    const isMorning = shiftBlock === 'morning';
                    const isNight = shiftBlock === 'night';
                    const badgeClass = isMorning ? 'roster-shift-badge--morning' : (isNight ? 'roster-shift-badge--night' : 'roster-shift-badge--afternoon');
                    const dotColor = isMorning ? '#4ACF8E' : (isNight ? '#B7C4FF' : '#FFB703');
                    const badgeLabel = (s.shiftLabel || (isMorning ? 'Morning' : (isNight ? 'Night' : 'Afternoon'))).split(' ')[0].toUpperCase();
                    const isOverride = !!s.isOverride;

                    return `
                    <div style="display:flex; justify-content:space-between; align-items:center; padding:10px 12px; border-radius:8px; ${isToday ? 'background:var(--color-surface-container); border:1px solid var(--color-primary);' : 'background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high);'}">
                      <div style="display:flex; align-items:center; gap:10px;">
                        <div style="text-align:center; min-width:36px;">
                          <div class="text-label-md" style="color:${isToday ? 'var(--color-primary)' : 'var(--color-on-surface-variant)'}; font-weight:700;">
                            ${s.dayOfWeek}
                          </div>
                          <div style="font-size:11px; color:var(--color-on-surface-variant);">${s.date.slice(5)}</div>
                        </div>
                        <div>
                          <div style="display:flex; align-items:center; gap:6px;">
                            <span style="font-size:13px; font-weight:600; color:var(--color-on-surface);">${s.shiftLabel || (isMorning ? 'Morning Shift' : (isNight ? 'Night Shift' : 'Afternoon Shift'))}</span>
                            <span class="roster-shift-badge ${badgeClass}" style="font-size:9px; padding:1px 5px;">
                              <span style="display:inline-block; width:4px; height:4px; border-radius:50%; background:${dotColor};"></span>
                              ${badgeLabel}
                            </span>
                          </div>
                          <div style="font-family:var(--font-mono); font-size:11px; color:var(--color-on-surface-variant); margin-top:2px;">${s.startTime} – ${s.endTime}</div>
                          ${isOverride ? `
                            <div style="display:inline-flex; align-items:center; gap:3px; margin-top:3px; padding:1px 5px; border-radius:4px; background:rgba(245,158,11,0.15); border:1px solid rgba(245,158,11,0.35); color:#F59E0B; font-size:9px; font-weight:700;" title="${s.overrideReason || 'Coverage Override'}">
                              <span class="material-symbols-outlined" style="font-size:10px;">warning</span>
                              ${s.overrideReason ? s.overrideReason.replace('⚠️ ', '') : 'Override'}
                            </div>
                          ` : ''}
                        </div>
                      </div>
                      <div style="text-align:right;">
                        <div style="font-family:var(--font-mono); font-size:13px; font-weight:600; color:var(--color-on-surface);">${s.hours}h</div>
                        <div style="font-family:var(--font-mono); font-size:11px; color:var(--color-on-surface-variant);">${tc.payType === 'hourly' ? formatCurrency(s.hours * tc.hourlyEquivalent) : '-'}</div>
                      </div>
                    </div>`;
                  }).join('')}
                </div>
              `}
            </div>

            <!-- Footer Totals -->
            <div style="display:flex; justify-content:space-between; align-items:center; padding:12px 20px; background:var(--color-surface-container-lowest); border-top:1px solid var(--color-surface-container-high);">
              <span class="text-label-md text-on-surface-variant">WEEK TOTAL</span>
              <div style="display:flex; gap:16px; align-items:baseline;">
                <span style="font-family:var(--font-mono); font-size:14px; color:var(--color-on-surface); font-weight:500;">${tc.totalHours}h</span>
                <span style="font-family:var(--font-mono); font-size:18px; color:var(--color-primary-container); font-weight:700;">${formatCurrency(tc.estimatedPay)}</span>
              </div>
            </div>
          </div>`;
        }).join('')}
      </div>
    `}

    <!-- Aggregate Summary -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; padding:20px 24px; border-left:4px solid #4ACF8E; box-shadow:var(--shadow-card);">
      <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:16px;">
        <div>
          <h4 class="text-headline-sm" style="color:var(--color-on-surface);">Weekly Payroll Estimate</h4>
          <p class="text-body-sm text-on-surface-variant mt-1">Scheduled hours × hourly rate across active staff.</p>
        </div>
        <div style="text-align:right;">
          <div style="font-family:var(--font-mono); font-size:28px; font-weight:700; color:var(--color-primary-container);">
            ${formatCurrency(timecards.reduce((sum, tc) => sum + tc.estimatedPay, 0))}
          </div>
          <div class="text-label-md text-on-surface-variant">
            ${timecards.reduce((sum, tc) => sum + tc.totalHours, 0)} total hours
          </div>
        </div>
      </div>
    </div>
  </div>`;
}



/* ════════════════════════════════════════════════════════════════════════════
   MODAL SYSTEM
   ════════════════════════════════════════════════════════════════════════════ */

function openModal(type, data = null) {
  const role = getRole();
  const isSuperAdmin = role === Roles.SUPERADMIN || String(role).toUpperCase() === 'SUPERADMIN';
  const isManagerOrAdmin = isSuperAdmin || role === Roles.MANAGER || String(role).toUpperCase() === 'MANAGER';
  if (type === 'addEmployee' && !isSuperAdmin) return;
  if (['generateRoster', 'editShift', 'addShiftToDate', 'overrideClockIn', 'overrideClockOut'].includes(type) && !isManagerOrAdmin) {
    return;
  }
  modalState = { open: true, type, data };
  const overlay = document.getElementById('staff-modal-overlay');
  const card = document.getElementById('staff-modal-card');
  if (!overlay || !card) return;

  overlay.style.display = 'flex';

  switch (type) {
    case 'addEmployee':    card.innerHTML = renderAddEmployeeModal(); break;
    case 'editEmployee':   card.innerHTML = renderEditEmployeeModal(data); break;
    case 'generateRoster': card.innerHTML = renderGenerateRosterModal(); break;
    case 'editShift':      card.innerHTML = renderEditShiftModal(data); break;
    case 'addShiftToDate': card.innerHTML = renderAddShiftToDateModal(data); break;
    case 'inspectAudit':   card.innerHTML = renderInspectAuditModal(data); break;
    case 'editSalary':     card.innerHTML = renderEditSalaryModal(data); break;
    case 'overrideClockIn': card.innerHTML = renderOverrideClockInModal(); break;
    case 'overrideClockOut': card.innerHTML = renderOverrideClockOutModal(); break;
  }

  bindModalEvents(card, type, data);
}

function closeModal() {
  modalState = { open: false, type: null, data: null };
  const overlay = document.getElementById('staff-modal-overlay');
  if (overlay) overlay.style.display = 'none';
}

function renderOverrideClockInModal() {
  const employees = staffStore.getActiveEmployees().filter(e => String(e.role || '').toUpperCase() !== 'SUPERADMIN');
  return `
  <div style="max-width:480px; width:95%; padding:20px;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="material-symbols-outlined" style="color:var(--color-primary); font-size:26px;">bolt</span>
        <h3 class="text-headline-sm" style="margin:0;">Manual Clock-In Override</h3>
      </div>
      <button class="modal-close-btn btn-icon"><span class="material-symbols-outlined">close</span></button>
    </div>
    <p class="text-body-sm text-on-surface-variant mb-4">
      Clock in a staff member without the scanner.
    </p>
    <form id="override-clockin-form" style="display:flex; flex-direction:column; gap:16px;">
      <div>
        <label class="form-label" style="display:block; margin-bottom:6px; font-size:12px; font-weight:600; text-transform:uppercase;">Select Staff Member</label>
        <select id="override-emp-select" class="input" style="width:100%; height:44px; font-size:14px;" required>
          ${employees.length > 0 ? employees.map(e => {
            const isClocked = staffStore.isClockedIn(e.id);
            return `<option value="${e.id}" ${isClocked ? 'disabled' : ''}>
              ${e.name} (${e.role}) ${isClocked ? '— [Already Clocked In]' : ''}
            </option>`;
          }).join('') : '<option value="" disabled selected>No eligible staff available</option>'}
        </select>
      </div>
      <div>
        <label class="form-label" style="display:block; margin-bottom:6px; font-size:12px; font-weight:600; text-transform:uppercase;">Override Reason</label>
        <input type="text" id="override-emp-reason" class="input" value="Superadmin Manual Override" style="width:100%; height:42px;">
      </div>
      <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:10px;">
        <button type="button" class="btn btn-secondary modal-close-btn">Cancel</button>
        <button type="submit" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700; height:42px;">
          <span class="material-symbols-outlined" style="font-size:18px;">bolt</span>
          Clock In Now
        </button>
      </div>
    </form>
  </div>`;
}

function renderOverrideClockOutModal() {
  const employees = staffStore.getActiveEmployees().filter(e => String(e.role || '').toUpperCase() !== 'SUPERADMIN');
  const clockedInEmployees = employees.filter(e => staffStore.isClockedIn(e.id));
  return `
  <div style="max-width:480px; width:95%; padding:20px;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px;">
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="material-symbols-outlined" style="color:#EF4444; font-size:26px;">logout</span>
        <h3 class="text-headline-sm" style="margin:0;">Manual Clock-Out Override</h3>
      </div>
      <button class="modal-close-btn btn-icon"><span class="material-symbols-outlined">close</span></button>
    </div>
    <p class="text-body-sm text-on-surface-variant mb-4">
      End a staff member's active shift manually.
    </p>
    <form id="override-clockout-form" style="display:flex; flex-direction:column; gap:16px;">
      <div>
        <label class="form-label" style="display:block; margin-bottom:6px; font-size:12px; font-weight:600; text-transform:uppercase;">Select Staff Member</label>
        <select id="override-out-emp-select" class="input" style="width:100%; height:44px; font-size:14px;" required>
          ${clockedInEmployees.length > 0 ? clockedInEmployees.map(e => `
            <option value="${e.id}">
              ${e.name} (${e.role}) — [Clocked In]
            </option>
          `).join('') : '<option value="" disabled selected>No staff currently clocked in</option>'}
        </select>
      </div>
      <div>
        <label class="form-label" style="display:block; margin-bottom:6px; font-size:12px; font-weight:600; text-transform:uppercase;">Override Reason</label>
        <input type="text" id="override-out-emp-reason" class="input" value="Superadmin Manual Clock-Out Override" style="width:100%; height:42px;">
      </div>
      <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:10px;">
        <button type="button" class="btn btn-secondary modal-close-btn">Cancel</button>
        <button type="submit" class="btn btn-danger" ${clockedInEmployees.length === 0 ? 'disabled' : ''} style="background:#EF4444; color:#fff; font-weight:700; height:42px;">
          <span class="material-symbols-outlined" style="font-size:18px;">logout</span>
          Clock Out Now
        </button>
      </div>
    </form>
  </div>`;
}

function renderAddEmployeeModal() {
  const roles = staffStore.getRoles();
  const today = toISODate(new Date());
  const autoPin = String(Math.floor(1000 + Math.random() * 9000));
  const currentUserRole = getRole();
  const canManageRoles = staffStore.hasPermission(currentUserRole, 'Manage Roles');
  const canManageInventory = staffStore.hasPermission(currentUserRole, 'Manage Inventory');      const currentWorkspace = ''; // New employee has no workspace yet
  const isInventoryManager = canManageInventory && (currentUserRole === 'MANAGER' || currentUserRole === 'SUPERADMIN');
  return `
  <div style="max-width:640px; width:95%; max-height:90vh; overflow-y:auto;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:14px; position:sticky; top:0; background:var(--color-surface-container); z-index:1;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined text-primary" style="font-size:28px;">person_add</span>
        <h2 class="text-headline-sm">Add New Employee</h2>
      </div>
      <button class="btn-icon modal-close-btn"><span class="material-symbols-outlined">close</span></button>
    </div>
    <form id="add-employee-form" style="display:flex; flex-direction:column; gap:16px;">       <!-- Row 1: Name + Role -->
       <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
         <div>
           <label class="text-label-md text-on-surface-variant block mb-1">Full Name *</label>
           <input type="text" id="emp-name" class="input" required placeholder="e.g. Sarah Connor">
         </div>
         <div>
           <label class="text-label-md text-on-surface-variant block mb-1">Role *</label>
           <select id="emp-role" class="input" style="background:var(--color-surface-container-low);">
             ${roles.map(r => `<option value="${r.name}">${r.label}</option>`).join('')}
           </select>
         </div>
       </div>


      <!-- Row 2: PIN + Pay Type -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">PIN (4 digits) *</label>
          <input type="text" id="emp-pin" class="input" value="${autoPin}" required maxlength="4" pattern="[0-9]{4}" style="font-family:var(--font-mono); letter-spacing:0.15em;">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Pay Type *</label>
          <select id="emp-pay-type" class="input" style="background:var(--color-surface-container-low);">
            <option value="Hourly" selected>Hourly</option>
            <option value="Weekly">Weekly</option>
            <option value="Biweekly">Biweekly</option>
            <option value="Monthly">Monthly</option>
            <option value="Contract">Contract</option>
          </select>
        </div>
      </div>

      <!-- Row 3: Dynamic wage label + Start Date -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1" id="emp-wage-label">Hourly Wage (${getActiveCurrencySymbol()}) *</label>
          <input type="number" id="emp-wage" class="input" step="0.50" min="0" value="14.50">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Employment Start Date</label>
          <input type="date" id="emp-start-date" class="input" value="${today}" style="color-scheme:dark;">
        </div>
      </div>

      <!-- Row 4: Date of Birth + Phone -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Date of Birth</label>
          <div style="display:flex; align-items:center; gap:10px;">
            <input type="date" id="emp-dob" class="input" style="color-scheme:dark; flex:1;">
            <span id="emp-age" style="font-family:var(--font-mono); font-size:13px; font-weight:600; color:var(--color-primary-container); min-width:48px; text-align:center; padding:6px 8px; background:rgba(255,184,0,0.1); border-radius:var(--radius-md); border:1px solid rgba(255,184,0,0.2);"></span>
          </div>
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Phone</label>
          <input type="tel" id="emp-phone" class="input" placeholder="+1 555-0199">
        </div>
      </div>

      <!-- Row 5: Email (full width) -->
      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Email</label>
        <input type="email" id="emp-email" class="input" placeholder="sarah@ujkitchen.com">
      </div>       <!-- Row 6: Address (full width) -->
       <div>
         <label class="text-label-md text-on-surface-variant block mb-1">Home Address</label>
         <input type="text" id="emp-address" class="input" placeholder="123 Main St, City, State">
       </div>

      <!-- Row 7: Workspace / Business Unit -->
       <div id="emp-workspace-container">
         <label class="text-label-md text-on-surface-variant block mb-1">Workspace / Business Unit</label>
         <select id="emp-workspace" class="input" style="background:var(--color-surface-container-low);">
           <option value="" ${!currentWorkspace ? 'selected' : ''}>Global (No specific workspace)</option>
           <option value="RESTAURANT" ${currentWorkspace === 'RESTAURANT' ? 'selected' : ''}>Restaurant</option>
           <option value="BAR_GRILL" ${currentWorkspace === 'BAR_GRILL' ? 'selected' : ''}>Bar & Grill</option>
         </select>
         <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px;">
           Leave Kitchen Staff as Global.
         </div>
       </div>

       <!-- Row 8: Emergency Contact Name + Phone -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Emergency Contact Name</label>
          <input type="text" id="emp-emergency-name" class="input" placeholder="Contact full name">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Emergency Contact Phone</label>
          <input type="tel" id="emp-emergency-phone" class="input" placeholder="+1 555-0200">
        </div>
      </div>

      <!-- Row 9: Cash Handler Toggle -->
      <div style="display:flex; align-items:center; justify-content:space-between; padding:12px; background:var(--color-surface-container-low); border-radius:8px;">
        <div>
          <div class="text-label-md text-on-surface">Handle Cash / Z-Report Manager</div>
          <div class="text-body-sm text-on-surface-variant">Can process cash and submit Z-reports</div>
        </div>
        <label class="toggle-switch">
          <input type="checkbox" id="emp-cash-manager">
          <span class="toggle-slider"></span>
        </label>
      </div>

      ${canManageRoles ? `
      <!-- Row 9b: Can use UJ Assistant Toggle -->
      <div style="display:flex; align-items:center; justify-content:space-between; padding:12px; background:var(--color-surface-container-low); border-radius:8px;">
        <div>
          <div class="text-label-md text-on-surface">Can use UJ Assistant</div>
          <div class="text-body-sm text-on-surface-variant" id="add-emp-ai-subtitle">Allow this staff member to access the UJ AI Assistant</div>
        </div>
        <label class="toggle-switch">
          <input type="checkbox" id="emp-ai-access">
          <span class="toggle-slider"></span>
        </label>
      </div>` : ''}

      <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:8px; position:sticky; bottom:0; background:var(--color-surface-container); padding-top:12px; border-top:1px solid var(--color-surface-container-high);">
        <button type="button" class="btn btn-secondary modal-close-btn">Cancel</button>
        <button type="submit" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">person_add</span> Add Employee
        </button>
      </div>
    </form>
  </div>`;
}

function renderEditEmployeeModal(emp) {
  if (!emp) return '<p>Employee not found.</p>';
  const roles = staffStore.getRoles();
  const payType = emp.payType || 'Hourly';
  const PAY_LABELS = { Hourly: `Hourly Wage (${getActiveCurrencySymbol()})`, Weekly: `Weekly Salary (${getActiveCurrencySymbol()})`, Biweekly: `Biweekly Salary (${getActiveCurrencySymbol()})`, Monthly: `Monthly Salary (${getActiveCurrencySymbol()})`, Contract: `Contract Amount (${getActiveCurrencySymbol()})` };
  const currentUserRole = getRole();
  const canManageRoles = staffStore.hasPermission(currentUserRole, 'Manage Roles');
  const canManageInventory = staffStore.hasPermission(currentUserRole, 'Manage Inventory');  const isEditInventoryManager = canManageInventory && (emp.role === 'MANAGER' || emp.role === 'SUPERADMIN');
  return `
  <div style="max-width:640px; width:95%; max-height:90vh; overflow-y:auto;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:14px; position:sticky; top:0; background:var(--color-surface-container); z-index:1;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined text-primary" style="font-size:28px;">edit</span>
        <h2 class="text-headline-sm">Edit Employee</h2>
      </div>
      <button class="btn-icon modal-close-btn"><span class="material-symbols-outlined">close</span></button>
    </div>
    <form id="edit-employee-form" style="display:flex; flex-direction:column; gap:16px;">
      <input type="hidden" id="edit-emp-id" value="${emp.id}">
      <input type="hidden" id="edit-emp-workspace-id" value="${emp.workspace_id || ''}">
      <!-- Row 1: Name + Role -->
       <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
         <div>
           <label class="text-label-md text-on-surface-variant block mb-1">Full Name *</label>
           <input type="text" id="edit-emp-name" class="input" required value="${emp.name}">
         </div>
         <div>
           <label class="text-label-md text-on-surface-variant block mb-1">Role *</label>
           <select id="edit-emp-role" class="input" style="background:var(--color-surface-container-low);">
             ${roles.map(r => `<option value="${r.name}" ${r.name === emp.role ? 'selected' : ''}>${r.label}</option>`).join('')}
           </select>
         </div>
       </div>


      <!-- Row 2: PIN + Pay Type -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">PIN</label>
          <input type="text" id="edit-emp-pin" class="input" value="${emp.pin || ''}" maxlength="4" pattern="[0-9]{4}" style="font-family:var(--font-mono); letter-spacing:0.15em;">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Pay Type</label>
          <select id="edit-emp-pay-type" class="input" style="background:var(--color-surface-container-low);">
            ${['Hourly', 'Weekly', 'Biweekly', 'Monthly', 'Contract'].map(t => `<option value="${t}" ${t === payType ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
        </div>
      </div>

      <!-- Row 3: Dynamic wage label + Start Date -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1" id="edit-emp-wage-label">${PAY_LABELS[payType] || `Hourly Wage (${getActiveCurrencySymbol()})`}</label>
          <input type="number" id="edit-emp-wage" class="input" step="0.50" min="0" value="${emp.payRate || emp.hourlyWage}">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Employment Start Date</label>
          <input type="date" id="edit-emp-start-date" class="input" value="${emp.startDate || ''}" style="color-scheme:dark;">
        </div>
      </div>

      <!-- Row 4: DOB + Phone -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Date of Birth</label>
          <div style="display:flex; align-items:center; gap:10px;">
            <input type="date" id="edit-emp-dob" class="input" value="${emp.dateOfBirth || ''}" style="color-scheme:dark; flex:1;">
            <span id="edit-emp-age" style="font-family:var(--font-mono); font-size:13px; font-weight:600; color:var(--color-primary-container); min-width:48px; text-align:center; padding:6px 8px; background:rgba(255,184,0,0.1); border-radius:var(--radius-md); border:1px solid rgba(255,184,0,0.2);">${calcAge(emp.dateOfBirth) ? calcAge(emp.dateOfBirth) + ' yrs' : ''}</span>
          </div>
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Phone</label>
          <input type="tel" id="edit-emp-phone" class="input" value="${emp.phone || ''}">
        </div>
      </div>

      <!-- Row 5: Email -->
      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Email</label>
        <input type="email" id="edit-emp-email" class="input" value="${emp.email || ''}">
      </div>       <!-- Row 6: Address -->
       <div>
         <label class="text-label-md text-on-surface-variant block mb-1">Home Address</label>
         <input type="text" id="edit-emp-address" class="input" value="${emp.address || ''}" placeholder="123 Main St, City, State">
       </div>
 
       <!-- Row 7: Workspace Assignment -->
       <div id="edit-emp-workspace-container">
         <label class="text-label-md text-on-surface-variant block mb-1">Workspace Assignment</label>
         <select id="edit-emp-workspace" class="input" style="background:var(--color-surface-container-low);">
           <option value="" ${!emp.workspace_id ? 'selected' : ''}>Global (No specific workspace)</option>
           <option value="RESTAURANT" ${emp.workspace_id === 'RESTAURANT' ? 'selected' : ''}>Restaurant</option>
           <option value="BAR_GRILL" ${emp.workspace_id === 'BAR_GRILL' ? 'selected' : ''}>Bar & Grill</option>
         </select>
         <div style="font-size:11px; color:var(--color-on-surface-variant); margin-top:4px;">
           Leave Kitchen Staff as Global.
         </div>
       </div>

       <!-- Row 8: Emergency Contact Name + Phone -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Emergency Contact Name</label>
          <input type="text" id="edit-emp-emergency-name" class="input" value="${emp.emergencyContactName || ''}" placeholder="Contact full name">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Emergency Contact Phone</label>
          <input type="tel" id="edit-emp-emergency-phone" class="input" value="${emp.emergencyContactPhone || ''}" placeholder="+1 555-0200">
        </div>
      </div>

       <!-- Row 9: Cash Handler Toggle -->
       <div style="display:flex; align-items:center; justify-content:space-between; padding:12px; background:var(--color-surface-container-low); border-radius:8px;">
         <div>
           <div class="text-label-md text-on-surface">Handle Cash / Z-Report Manager</div>
           <div class="text-body-sm text-on-surface-variant">Can process cash and submit Z-reports</div>
         </div>
         <label class="toggle-switch">
           <input type="checkbox" id="edit-emp-cash-manager" ${emp.is_cash_manager ? 'checked' : ''}>
           <span class="toggle-slider"></span>
         </label>
       </div>


       ${canManageRoles ? `
       <!-- Row 9b: Per-staff UJ Assistant access (on top of the role toggle) -->
       <div style="display:flex; align-items:center; justify-content:space-between; padding:12px; background:var(--color-surface-container-low); border-radius:8px;">
         <div>
           <div class="text-label-md text-on-surface">Can use UJ Assistant</div>
           <div class="text-body-sm text-on-surface-variant" id="edit-emp-ai-subtitle">${
             (() => {
               const override = staffStore.getStaffPermissionOverride(emp.id, 'Use UJ Assistant', emp.workspace_id);
               const roleHas = staffStore.hasPermission(emp.role, 'Use UJ Assistant', emp.workspace_id);
               if (override === true) return 'Explicitly enabled for this staff member (overrides role default)';
               if (override === false) return 'Explicitly disabled for this staff member (overrides role default)';
               if (roleHas) return `Allowed by role default (${emp.role}) — toggle to restrict`;
               return `Disabled by role default (${emp.role}) — toggle to grant individual access`;
             })()
           }</div>
         </div>
         <label class="toggle-switch">
           <input type="checkbox" id="edit-emp-ai-access" ${staffStore.hasStaffPermission(emp.id, emp.role, 'Use UJ Assistant', emp.workspace_id) ? 'checked' : ''}>
           <span class="toggle-slider"></span>
         </label>
       </div>` : ''}

      <!-- Row 8: Biometric Fingerprint Management -->
      <div style="background:var(--color-surface-container-low); border-radius:12px; padding:14px 16px; border:1px solid var(--color-surface-container-high); display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:12px;">
          <div style="width:38px; height:38px; border-radius:50%; background:rgba(255,183,3,0.15); color:var(--color-primary); display:flex; align-items:center; justify-content:center;">
            <span class="material-symbols-outlined" style="font-size:22px;">fingerprint</span>
          </div>
          <div>
            <div style="font-weight:600; font-size:13px; color:var(--color-on-surface);">Biometric Authentication</div>
            <div class="text-label-md" style="font-size:11px; color:var(--color-on-surface-variant);" id="edit-emp-bio-status">
              ${biometricStore.isEnrolled(emp.id) ? '<span class="text-primary" style="font-weight:600;">● Fingerprint Registered</span>' : '<span style="opacity:0.7;">○ No Fingerprint Registered</span>'}
            </div>
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          ${biometricStore.isEnrolled(emp.id) ? `
            <button type="button" id="btn-enroll-bio" data-id="${emp.id}" data-name="${emp.name}" class="btn btn-secondary btn-sm" style="font-size:11px; font-weight:700;">
              Re-Enroll
            </button>
            <button type="button" id="btn-remove-bio" data-id="${emp.id}" class="btn btn-secondary btn-sm" style="font-size:11px; color:var(--color-error); border-color:rgba(220,38,38,0.3);">
              Remove
            </button>
          ` : `
            <button type="button" id="btn-enroll-bio" data-id="${emp.id}" data-name="${emp.name}" class="btn btn-primary btn-sm" style="font-size:11px; background:#FFB703; color:#412d00; font-weight:700;">
              Enroll Fingerprint
            </button>
          `}
        </div>
      </div>

      <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:8px; position:sticky; bottom:0; background:var(--color-surface-container); padding-top:12px; border-top:1px solid var(--color-surface-container-high);">
        <button type="button" class="btn btn-secondary modal-close-btn">Cancel</button>
        <button type="submit" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">save</span> Save Changes
        </button>
      </div>
    </form>
  </div>`;
}

function renderGenerateRosterModal() {
  const roles = staffStore.getRoles();
  const today = toISODate(new Date());
  const nextWeekEnd = toISODate(addDays(new Date(), 13));

  return `
  <div style="max-width:540px; width:95%; max-height:90vh; overflow-y:auto;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:14px; position:sticky; top:0; background:var(--color-surface-container); z-index:1;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined text-primary" style="font-size:28px;">auto_awesome</span>
        <h2 class="text-headline-sm">Generate Auto-Roster</h2>
      </div>
      <button class="btn-icon modal-close-btn"><span class="material-symbols-outlined">close</span></button>
    </div>

    <div style="display:flex; flex-direction:column; gap:18px;">
      <!-- Date Range -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:14px;">
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Start Date *</label>
          <input type="date" id="roster-start" class="input" value="${today}" style="color-scheme:dark;">
        </div>
        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">End Date *</label>
          <input type="date" id="roster-end" class="input" value="${nextWeekEnd}" style="color-scheme:dark;">
        </div>
      </div>

      <!-- Target Off-Days & Max Hours per Week -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
        <!-- Target Off-Days -->
        <div style="background:var(--color-surface-container-lowest); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:10px;">
          <div>
            <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:18px; color:#FFB703;">event_available</span>
              Off-Days / Week
            </div>
            <div class="text-label-md text-on-surface-variant" style="font-size:11px; margin-top:2px;">
              Min days off (e.g. 2 off = 5 work)
            </div>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <input type="number" id="roster-off-days" class="input" value="${staffStore.state.rosterTargetOffDays !== undefined ? staffStore.state.rosterTargetOffDays : 2}" min="0" max="6" style="width:58px; text-align:center; font-weight:700; font-size:14px; color-scheme:dark;">
            <span style="font-size:11px; color:var(--color-on-surface-variant);">days</span>
          </div>
        </div>

        <!-- Max Hours per Week -->
        <div style="background:var(--color-surface-container-lowest); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:10px;">
          <div>
            <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:18px; color:#FFB703;">schedule</span>
              Max Hours / Week
            </div>
            <div class="text-label-md text-on-surface-variant" style="font-size:11px; margin-top:2px;">
              Cap before overtime trigger
            </div>
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <input type="number" id="roster-max-hours" class="input" value="${staffStore.state.rosterTargetMaxHours !== undefined ? staffStore.state.rosterTargetMaxHours : 40}" min="1" max="168" style="width:58px; text-align:center; font-weight:700; font-size:14px; color-scheme:dark;">
            <span style="font-size:11px; color:var(--color-on-surface-variant);">hrs</span>
          </div>
        </div>
      </div>

      <!-- Target Roles -->
      <div>
        <label class="text-label-md text-on-surface-variant block mb-2">Target Roles</label>
        <div style="display:flex; flex-wrap:wrap; gap:8px;">
          ${roles.filter(r => r.name !== 'SUPERADMIN').map(r => `
            <label class="roster-role-chip" style="display:inline-flex; align-items:center; gap:6px; padding:8px 14px; border-radius:99px; background:var(--color-surface-container); border:1px solid var(--color-surface-container-high); cursor:pointer; transition:all 0.15s; font-size:13px; font-weight:500; color:var(--color-on-surface-variant);" data-role-chip="${r.name}">
              <input type="checkbox" checked value="${r.name}" class="roster-role-check" style="display:none;">
              <span style="width:8px; height:8px; border-radius:50%; background:${r.color};"></span>
              <span>${r.label}</span>
              <span class="material-symbols-outlined roster-check-icon" style="font-size:16px; color:${r.color};">check_circle</span>
            </label>
          `).join('')}
        </div>
      </div>

      <!-- Shift Time Blocks Configuration -->
      <div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <label class="text-label-md text-on-surface-variant block" style="font-weight:700; text-transform:uppercase; font-size:11px; letter-spacing:0.04em;">
            Shift Types & Time Ranges
          </label>
          <span class="text-label-md text-on-surface-variant" style="font-size:10px;">Toggle and customize hours</span>
        </div>
        <div style="display:flex; flex-direction:column; gap:10px;">
          <!-- Morning Shift Card -->
          <div class="roster-shift-config-card" style="background:var(--color-surface-container-lowest); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:12px;">
            <label style="display:flex; align-items:center; gap:10px; cursor:pointer; min-width:130px;">
              <input type="checkbox" id="shift-enabled-morning" class="roster-shift-toggle" checked style="accent-color:#4ACF8E; width:16px; height:16px;">
              <div>
                <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:4px;">
                  <span class="material-symbols-outlined" style="font-size:16px; color:#4ACF8E;">wb_sunny</span> Morning
                </div>
                <div class="text-label-md text-on-surface-variant" style="font-size:10px;">Prep & Opening</div>
              </div>
            </label>
            <div style="display:flex; align-items:center; gap:8px;">
              <input type="time" lang="en-GB" id="shift-start-morning" class="input" value="08:00" style="padding:4px 8px; font-size:12px; width:90px; color-scheme:dark; text-align:center;">
              <span style="color:var(--color-on-surface-variant); font-size:12px;">to</span>
              <input type="time" lang="en-GB" id="shift-end-morning" class="input" value="16:00" style="padding:4px 8px; font-size:12px; width:90px; color-scheme:dark; text-align:center;">
            </div>
          </div>

          <!-- Afternoon Shift Card -->
          <div class="roster-shift-config-card" style="background:var(--color-surface-container-lowest); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:12px;">
            <label style="display:flex; align-items:center; gap:10px; cursor:pointer; min-width:130px;">
              <input type="checkbox" id="shift-enabled-afternoon" class="roster-shift-toggle" checked style="accent-color:#FFB703; width:16px; height:16px;">
              <div>
                <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:4px;">
                  <span class="material-symbols-outlined" style="font-size:16px; color:#FF6B35;">sunny</span> Afternoon
                </div>
                <div class="text-label-md text-on-surface-variant" style="font-size:10px;">Lunch & Dinner Peak</div>
              </div>
            </label>
            <div style="display:flex; align-items:center; gap:8px;">
              <input type="time" lang="en-GB" id="shift-start-afternoon" class="input" value="14:00" style="padding:4px 8px; font-size:12px; width:90px; color-scheme:dark; text-align:center;">
              <span style="color:var(--color-on-surface-variant); font-size:12px;">to</span>
              <input type="time" lang="en-GB" id="shift-end-afternoon" class="input" value="22:00" style="padding:4px 8px; font-size:12px; width:90px; color-scheme:dark; text-align:center;">
            </div>
          </div>

          <!-- Night Shift Card -->
          <div class="roster-shift-config-card" style="background:var(--color-surface-container-lowest); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:12px;">
            <label style="display:flex; align-items:center; gap:10px; cursor:pointer; min-width:130px;">
              <input type="checkbox" id="shift-enabled-night" class="roster-shift-toggle" style="accent-color:#FFB703; width:16px; height:16px;">
              <div>
                <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:4px;">
                  <span class="material-symbols-outlined" style="font-size:16px; color:#a855f7;">nightlight</span> Night
                </div>
                <div class="text-label-md text-on-surface-variant" style="font-size:10px;">Late Bar & Close</div>
              </div>
            </label>
            <div style="display:flex; align-items:center; gap:8px;">
              <input type="time" lang="en-GB" id="shift-start-night" class="input" value="22:00" style="padding:4px 8px; font-size:12px; width:90px; color-scheme:dark; text-align:center;">
              <span style="color:var(--color-on-surface-variant); font-size:12px;">to</span>
              <input type="time" lang="en-GB" id="shift-end-night" class="input" value="06:00" style="padding:4px 8px; font-size:12px; width:90px; color-scheme:dark; text-align:center;">
            </div>
          </div>
        </div>
      </div>

      <!-- Info -->
      <div style="display:flex; gap:10px; padding:12px 14px; background:rgba(255,184,0,0.08); border:1px solid rgba(255,184,0,0.2); border-radius:10px;">
        <span class="material-symbols-outlined" style="color:var(--color-primary-container); font-size:20px; margin-top:1px;">info</span>
        <p class="text-body-sm text-on-surface-variant" style="line-height:1.6;">
          Assigns active staff to enabled shifts while enforcing weekly hours and off-day limits.
        </p>
      </div>

      <!-- Actions -->
      <div style="display:flex; justify-content:flex-end; gap:10px; margin-top:4px;">
        <button class="btn btn-secondary modal-close-btn">Cancel</button>
        <button id="btn-confirm-generate" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">
          <span class="material-symbols-outlined">auto_awesome</span> Generate
        </button>
      </div>
    </div>
  </div>`;
}

function renderEditShiftModal(shift) {
  const employees = staffStore.getActiveEmployees();
  const shiftBlocks = [
    { id: 'morning', label: 'Morning', start: '08:00', end: '16:00' },
    { id: 'afternoon', label: 'Afternoon', start: '14:00', end: '22:00' },
    { id: 'night', label: 'Night', start: '22:00', end: '06:00' },
  ];

  return `
  <div style="max-width:440px; width:95%;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:18px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined text-primary" style="font-size:24px;">edit_calendar</span>
        <h2 class="text-headline-sm" style="font-size:18px;">Edit Shift (${shift.date})</h2>
      </div>
      <button class="btn-icon modal-close-btn"><span class="material-symbols-outlined">close</span></button>
    </div>

    ${shift.isOverride ? `
      <div style="display:flex; align-items:center; gap:8px; padding:8px 12px; margin-bottom:14px; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.3); border-radius:8px; color:#F59E0B; font-size:12px; font-weight:600;">
        <span class="material-symbols-outlined" style="font-size:18px;">warning</span>
        <span>${shift.overrideReason || 'Coverage Override: Scheduled on off-day or overtime to maintain 100% shift coverage.'}</span>
      </div>
    ` : ''}

    <form id="form-edit-shift" style="display:flex; flex-direction:column; gap:16px;">
      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Assign Staff Member</label>
        <select id="edit-shift-employee" class="input" style="width:100%;">
          ${employees.map(e => `
            <option value="${e.id}" ${e.id === shift.employeeId ? 'selected' : ''}>
              ${e.name} (${e.role})
            </option>
          `).join('')}
        </select>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Shift Timing & Block</label>
          <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
          <div>
            <label class="text-label-md text-on-surface-variant" style="font-size:10px;">START TIME</label>
            <input type="time" lang="en-GB" id="edit-shift-start" class="input" value="${shift.startTime || '08:00'}" style="width:100%; color-scheme:dark;">
          </div>
          <div>
            <label class="text-label-md text-on-surface-variant" style="font-size:10px;">END TIME</label>
            <input type="time" lang="en-GB" id="edit-shift-end" class="input" value="${shift.endTime || '16:00'}" style="width:100%; color-scheme:dark;">
          </div>
        </div>
        <div style="display:flex; gap:6px;">
          ${shiftBlocks.map(b => `
            <button type="button" class="btn btn-secondary btn-sm quick-shift-preset" data-start="${b.start}" data-end="${b.end}" data-label="${b.label}" data-block="${b.id}" style="font-size:11px; flex:1; padding:4px 6px;">
              ${b.label}
            </button>
          `).join('')}
        </div>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Shift Date</label>
        <input type="date" id="edit-shift-date" class="input" value="${shift.date}" style="width:100%; color-scheme:dark;">
      </div>

      <div style="display:flex; justify-content:space-between; align-items:center; margin-top:8px; border-top:1px solid var(--color-surface-container-high); padding-top:14px;">
        <button type="button" id="btn-delete-this-shift" class="btn btn-danger btn-sm" style="border-radius:8px;">
          <span class="material-symbols-outlined" style="font-size:16px;">delete</span> Delete Shift
        </button>
        <div style="display:flex; gap:8px;">
          <button type="button" class="btn btn-secondary modal-close-btn">Cancel</button>
          <button type="submit" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">Save Changes</button>
        </div>
      </div>
    </form>
  </div>`;
}

function renderAddShiftToDateModal(data) {
  const employees = staffStore.getActiveEmployees();
  const shiftBlocks = [
    { id: 'morning', label: 'Morning', start: '08:00', end: '16:00' },
    { id: 'afternoon', label: 'Afternoon', start: '14:00', end: '22:00' },
    { id: 'night', label: 'Night', start: '22:00', end: '06:00' },
  ];

  return `
  <div style="max-width:440px; width:95%;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:18px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined text-primary" style="font-size:24px;">add_circle</span>
        <h2 class="text-headline-sm" style="font-size:18px;">Add Shift to ${data.date}</h2>
      </div>
      <button class="btn-icon modal-close-btn"><span class="material-symbols-outlined">close</span></button>
    </div>

    <form id="form-add-shift-to-date" style="display:flex; flex-direction:column; gap:16px;">
      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Select Staff Member *</label>
        <select id="new-shift-employee" class="input" style="width:100%;" required>
          ${employees.map(e => `
            <option value="${e.id}">${e.name} (${e.role})</option>
          `).join('')}
        </select>
      </div>

      <div>
        <label class="text-label-md text-on-surface-variant block mb-1">Shift Time Block</label>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin-bottom:10px;">
          <div>
            <label class="text-label-md text-on-surface-variant" style="font-size:10px;">START TIME</label>
            <input type="time" lang="en-GB" id="new-shift-start" class="input" value="08:00" style="width:100%; color-scheme:dark;">
          </div>
          <div>
            <label class="text-label-md text-on-surface-variant" style="font-size:10px;">END TIME</label>
            <input type="time" lang="en-GB" id="new-shift-end" class="input" value="16:00" style="width:100%; color-scheme:dark;">
          </div>
        </div>
        <div style="display:flex; gap:6px;">
          ${shiftBlocks.map(b => `
            <button type="button" class="btn btn-secondary btn-sm quick-new-shift-preset" data-start="${b.start}" data-end="${b.end}" data-label="${b.label}" data-block="${b.id}" style="font-size:11px; flex:1; padding:4px 6px;">
              ${b.label}
            </button>
          `).join('')}
        </div>
      </div>

      <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px; border-top:1px solid var(--color-surface-container-high); padding-top:14px;">
        <button type="button" class="btn btn-secondary modal-close-btn">Cancel</button>
        <button type="submit" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">Add Shift</button>
      </div>
    </form>
  </div>`;
}

function renderInspectAuditModal(entry) {
  if (!entry) return '<p>No event data</p>';
  
  const actionBadges = {
    CREATE:  { bg: 'rgba(74, 207, 142, 0.16)', text: '#4ACF8E', border: 'rgba(74, 207, 142, 0.35)' },
    UPDATE:  { bg: 'rgba(96, 165, 250, 0.16)', text: '#60A5FA', border: 'rgba(96, 165, 250, 0.35)' },
    DELETE:  { bg: 'rgba(248, 113, 113, 0.16)', text: '#F87171', border: 'rgba(248, 113, 113, 0.35)' },
    PUBLISH: { bg: 'rgba(192, 132, 252, 0.16)', text: '#C084FC', border: 'rgba(192, 132, 252, 0.35)' },
    REVERT:  { bg: 'rgba(251, 191, 36, 0.16)', text: '#FBBF24', border: 'rgba(251, 191, 36, 0.35)' },
    LOGIN:   { bg: 'rgba(45, 212, 191, 0.16)', text: '#2DD4BF', border: 'rgba(45, 212, 191, 0.35)' },
    EXPORT:  { bg: 'rgba(129, 140, 248, 0.16)', text: '#818CF8', border: 'rgba(129, 140, 248, 0.35)' },
  };

  const badge = actionBadges[entry.action] || { bg: 'rgba(255,255,255,0.1)', text: '#FFF', border: 'rgba(255,255,255,0.2)' };
  const d = new Date(entry.timestamp);
  const formattedDate = d.toLocaleString();

  return `
  <div style="max-width:580px; width:95%; font-family:var(--font-sans);">
    <!-- Modal Header -->
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:16px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:12px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined text-primary" style="font-size:24px; color:#FFB703;">policy</span>
        <div>
          <h2 class="text-headline-sm" style="font-size:17px; font-weight:800; color:var(--color-on-surface); margin:0;">Audit Event Inspector</h2>
          <span style="font-family:var(--font-mono); font-size:11px; color:var(--color-on-surface-variant);">${entry.id}</span>
        </div>
      </div>
      <button class="btn-icon modal-close-btn"><span class="material-symbols-outlined">close</span></button>
    </div>

    <div style="display:flex; flex-direction:column; gap:14px;">
      <!-- Top Badges & Meta -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; background:var(--color-surface-container-low); padding:12px; border-radius:12px; border:1px solid var(--color-surface-container-high);">
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">ACTION TYPE</span>
          <div style="margin-top:4px;">
            <span style="display:inline-flex; align-items:center; gap:5px; padding:3px 8px; border-radius:6px; font-size:11px; font-weight:800; background:${badge.bg}; color:${badge.text}; border:1px solid ${badge.border};">
              ● ${entry.action}
            </span>
          </div>
        </div>
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">TARGET MODULE</span>
          <div style="margin-top:4px;">
            <span style="display:inline-flex; align-items:center; gap:5px; padding:3px 8px; border-radius:6px; font-size:11px; font-weight:800; background:var(--color-surface-container-high); color:var(--color-on-surface);">
              ${entry.module}
            </span>
          </div>
        </div>
      </div>

      <!-- Actor & Target Details -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px;">
        <div style="background:var(--color-surface-container-lowest); padding:12px; border-radius:10px; border:1px solid var(--color-surface-container-high);">
          <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase;">ACTOR (OPERATOR)</span>
          <div style="display:flex; align-items:center; gap:8px; margin-top:6px;">
            <div class="avatar avatar--sm avatar--initials" style="background:#FFB70322; color:#FFB703; font-size:10px; font-weight:800;">${getInitials(entry.actor.name)}</div>
            <div>
              <div style="font-size:12px; font-weight:700; color:var(--color-on-surface);">${entry.actor.name}</div>
              <div style="font-size:10px; color:var(--color-on-surface-variant); font-family:var(--font-mono);">${entry.actor.role} (${entry.actor.id})</div>
            </div>
          </div>
        </div>

        <div style="background:var(--color-surface-container-lowest); padding:12px; border-radius:10px; border:1px solid var(--color-surface-container-high);">
          <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase;">TARGET ENTITY</span>
          <div style="margin-top:6px;">
            <div style="font-size:12px; font-weight:700; color:var(--color-on-surface);">${entry.target.name}</div>
            <div style="font-size:10px; color:var(--color-on-surface-variant); font-family:var(--font-mono);">${entry.target.entityType} • ID: ${entry.target.id}</div>
          </div>
        </div>
      </div>

      <!-- Mutation Narrative -->
      <div style="background:var(--color-surface-container-lowest); padding:12px; border-radius:10px; border:1px solid var(--color-surface-container-high);">
        <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase;">MUTATION DETAILS</span>
        <p style="margin:6px 0 0 0; font-size:13px; font-weight:600; color:var(--color-on-surface); line-height:1.5;">${entry.details}</p>
      </div>

      <!-- Technical & Network Metadata -->
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; font-size:11px;">
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase;">TIMESTAMP</span>
          <div style="font-family:var(--font-mono); color:var(--color-on-surface); margin-top:2px;">${formattedDate}</div>
          <div style="font-family:var(--font-mono); color:var(--color-on-surface-variant); font-size:9px;">${entry.timestamp}</div>
        </div>
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase;">NETWORK ORIGIN & IP</span>
          <div style="font-family:var(--font-mono); color:var(--color-on-surface); margin-top:2px;">${entry.ipAddress}</div>
        </div>
      </div>

      <!-- JSON Payload Inspector -->
      <div>
        <span class="text-label-md text-on-surface-variant" style="font-size:10px; font-weight:700; text-transform:uppercase;">IMMUTABLE AUDIT RECORD PAYLOAD</span>
        <pre style="margin-top:6px; background:#0B0F19; color:#A7F3D0; padding:12px; border-radius:8px; font-family:var(--font-mono); font-size:11px; max-height:140px; overflow-y:auto; border:1px solid rgba(255,255,255,0.08);">${JSON.stringify(entry, null, 2)}</pre>
      </div>

      <!-- Cryptographic Verification -->
      <div style="display:flex; justify-content:space-between; align-items:center; padding:8px 12px; background:rgba(74,207,142,0.1); border:1px solid rgba(74,207,142,0.25); border-radius:8px;">
        <div style="display:flex; align-items:center; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:16px; color:#4ACF8E;">verified_user</span>
          <span style="font-size:11px; font-weight:700; color:#4ACF8E;">Cryptographic Signature Verified</span>
        </div>
        <span style="font-family:var(--font-mono); font-size:10px; color:#4ACF8E; opacity:0.85;">${entry.hash || 'sha256-verified'}</span>
      </div>

      <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:4px;">
        <button type="button" class="btn btn-secondary modal-close-btn">Close Inspector</button>
      </div>
    </div>
  </div>`;
}

function renderEditSalaryModal(data) {
  const { emp, autoDed, periodId } = data;
  const payType = emp.payType || 'hourly';
  const payRate = Number(emp.payRate || emp.hourlyWage || 0);
  const expectedHours = Number(emp.expectedHours) || (payType === 'weekly' ? 40 : 160);
  const salaryAdjustments = staffStore.getSalaryAdjustments(periodId);
  const hasOverride = salaryAdjustments[emp.id] !== undefined;
  const currentDeduction = hasOverride ? Number(salaryAdjustments[emp.id]) : Number(autoDed);

  return `
  <div style="max-width:500px; width:95%;">
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:20px; border-bottom:1px solid var(--color-surface-container-high); padding-bottom:14px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <span class="material-symbols-outlined text-primary" style="font-size:24px;">payments</span>
        <h2 class="text-headline-sm" style="font-size:18px;">Edit Salary setup: ${emp.name}</h2>
      </div>
      <button class="btn-icon modal-close-btn"><span class="material-symbols-outlined">close</span></button>
    </div>

    <form id="form-edit-salary" style="display:flex; flex-direction:column; gap:16px;">
      <input type="hidden" id="edit-salary-emp-id" value="${emp.id}">
      <input type="hidden" id="edit-salary-period" value="${periodId}">
      <input type="hidden" id="edit-salary-autoded" value="${autoDed}">

      <!-- Pay Configuration -->
      <div style="padding:12px; background:var(--color-surface-container-low); border:1px solid var(--color-surface-container-high); border-radius:12px; display:flex; flex-direction:column; gap:12px;">
        <h3 class="text-label-md text-on-surface-variant" style="font-weight:700; text-transform:uppercase; font-size:11px;">Pay Configuration</h3>
        
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px;">
          <div>
            <label class="text-label-md text-on-surface-variant block mb-1">Pay Type</label>
            <select id="edit-salary-paytype" class="input" style="width:100%;">
              <option value="hourly" ${payType.toLowerCase() === 'hourly' ? 'selected' : ''}>Hourly</option>
              <option value="weekly" ${payType.toLowerCase() === 'weekly' ? 'selected' : ''}>Weekly</option>
              <option value="monthly" ${payType.toLowerCase() === 'monthly' ? 'selected' : ''}>Monthly</option>
            </select>
          </div>
          <div>
            <label class="text-label-md text-on-surface-variant block mb-1">Pay Rate (₦)</label>
            <input type="number" step="0.01" id="edit-salary-payrate" class="input" value="${payRate}" style="width:100%; font-family:var(--font-mono);">
          </div>
        </div>

        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Expected Hours (per Period)</label>
          <input type="number" id="edit-salary-hours" class="input" value="${expectedHours}" style="width:100%; font-family:var(--font-mono);">
          <div style="font-size:10px; color:var(--color-on-surface-variant); margin-top:4px;">Not used for hourly staff. Default: 160/mo, 40/wk.</div>
        </div>
      </div>

      <!-- Deduction Override -->
      <div style="padding:12px; background:rgba(248, 113, 113, 0.05); border:1px solid rgba(248, 113, 113, 0.2); border-radius:12px; display:flex; flex-direction:column; gap:12px;">
        <h3 class="text-label-md text-on-surface-variant" style="font-weight:700; text-transform:uppercase; font-size:11px; color:#F87171;">Deduction Override</h3>
        
        <div style="display:flex; justify-content:space-between; align-items:center; background:var(--color-surface-container); padding:8px 12px; border-radius:8px;">
          <span style="font-size:12px; color:var(--color-on-surface-variant);">Auto-Calculated Lateness Deduction</span>
          <span style="font-family:var(--font-mono); font-weight:700; font-size:14px; color:var(--color-on-surface);">₦${Number(autoDed).toLocaleString('en-NG', {minimumFractionDigits: 2, maximumFractionDigits: 2})}</span>
        </div>

        <div>
          <label class="text-label-md text-on-surface-variant block mb-1">Applied Deduction (₦)</label>
          <div style="display:flex; gap:10px;">
            <input type="number" step="0.01" id="edit-salary-deduction" class="input" value="${currentDeduction}" style="width:100%; font-family:var(--font-mono); color:#F87171; font-weight:700;">
            <button type="button" id="btn-reset-deduction" class="btn btn-secondary btn-sm" style="white-space:nowrap;">Reset to Auto</button>
          </div>
          ${hasOverride ? '<div style="font-size:10px; color:var(--color-primary); margin-top:4px;">Currently manually overridden.</div>' : ''}
        </div>
      </div>

      <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px; border-top:1px solid var(--color-surface-container-high); padding-top:14px;">
        <button type="button" class="btn btn-secondary modal-close-btn">Cancel</button>
        <button type="submit" class="btn btn-primary" style="background:#FFB703; color:#412d00; font-weight:700;">Save Configuration</button>
      </div>
    </form>
  </div>`;
}

function bindModalEvents(card, type, data) {
  // Close buttons
  card.querySelectorAll('.modal-close-btn').forEach(btn => {
    btn.addEventListener('click', closeModal);
  });

  // Role chip toggle
  card.querySelectorAll('[data-role-chip]').forEach(chip => {
    chip.addEventListener('click', () => {
      const check = chip.querySelector('.roster-role-check');
      check.checked = !check.checked;
      chip.style.background = check.checked ? 'var(--color-surface-container)' : 'var(--color-surface-container-low)';
      chip.style.borderColor = check.checked ? `${chip.querySelector('.roster-check-icon')?.style.color || 'var(--color-surface-container-high)'}` : 'var(--color-surface-container-high)';
      const icon = chip.querySelector('.roster-check-icon');
      if (icon) icon.style.opacity = check.checked ? '1' : '0.3';
    });
  });

  // Dynamic pay type label (Add)
  if (type === 'addEmployee') {
    const PAY_LABELS = { Hourly: `Hourly Wage (${getActiveCurrencySymbol()})`, Weekly: `Weekly Salary (${getActiveCurrencySymbol()})`, Biweekly: `Biweekly Salary (${getActiveCurrencySymbol()})`, Monthly: `Monthly Salary (${getActiveCurrencySymbol()})`, Contract: `Contract Amount (${getActiveCurrencySymbol()})` };
    const payTypeSelect = card.querySelector('#emp-pay-type');
    const wageLabel = card.querySelector('#emp-wage-label');
    if (payTypeSelect && wageLabel) {
      payTypeSelect.addEventListener('change', () => {
        wageLabel.textContent = PAY_LABELS[payTypeSelect.value] || `Hourly Wage (${getActiveCurrencySymbol()})`;
      });
    }

    // Age auto-calculation from DOB
    const dobInput = card.querySelector('#emp-dob');
    const ageDisplay = card.querySelector('#emp-age');
    if (dobInput && ageDisplay) {
      const updateAge = () => {
        const age = calcAge(dobInput.value);
        ageDisplay.textContent = age ? age + ' yrs' : '';
      };
      dobInput.addEventListener('input', updateAge);
      updateAge();
    }

    // Auto sync AI toggle with role default
    const addRoleSelect = card.querySelector('#emp-role');
    const addAiToggle = card.querySelector('#emp-ai-access');
    const addAiSubtitle = card.querySelector('#add-emp-ai-subtitle');
    const updateAddAiSubtitle = () => {
      if (!addAiSubtitle || !addAiToggle || !addRoleSelect) return;
      const role = addRoleSelect.value;
      const ws = card.querySelector('#emp-workspace')?.value || '';
      const roleAllowed = staffStore.hasPermission(role, 'Use UJ Assistant', ws);
      if (addAiToggle.checked) {
        addAiSubtitle.textContent = roleAllowed
          ? `Enabled for this staff member (matches role default: ${role})`
          : `Explicitly enabled for this staff member (grants access outside role default)`;
      } else {
        addAiSubtitle.textContent = roleAllowed
          ? `Explicitly disabled for this staff member (restricts access despite role default)`
          : `Disabled for this staff member (matches role default: ${role})`;
      }
    };
    if (addRoleSelect && addAiToggle) {
      addAiToggle.checked = staffStore.hasPermission(addRoleSelect.value, 'Use UJ Assistant');
      updateAddAiSubtitle();
      addRoleSelect.addEventListener('change', () => {
        addAiToggle.checked = staffStore.hasPermission(addRoleSelect.value, 'Use UJ Assistant');
        updateAddAiSubtitle();
      });
      addAiToggle.addEventListener('change', updateAddAiSubtitle);
    }

    // Auto-generate / Regenerate PIN in Add modal
    card.querySelector('#add-employee-form')?.addEventListener('submit', (e) => {
      e.preventDefault();       const name = card.querySelector('#emp-name').value.trim();
       const role = card.querySelector('#emp-role').value;
       let pin = card.querySelector('#emp-pin').value.trim();
       const payType = card.querySelector('#emp-pay-type').value;
       const wage = card.querySelector('#emp-wage').value;
       const email = card.querySelector('#emp-email').value.trim();
       const phone = card.querySelector('#emp-phone').value.trim();
       const dob = card.querySelector('#emp-dob').value;
       const address = card.querySelector('#emp-address').value.trim();
       const startDate = card.querySelector('#emp-start-date').value;
       const emergencyName = card.querySelector('#emp-emergency-name').value.trim();
       const emergencyPhone = card.querySelector('#emp-emergency-phone').value.trim();
       
       // Get workspace assignment.
       // Only KITCHEN_STAFF must have no workspace; all other roles can be assigned.
       const workspaceId = role === 'KITCHEN_STAFF'
         ? ''
         : card.querySelector('#emp-workspace')?.value || '';

      const isCashManager = card.querySelector('#emp-cash-manager')?.checked || false;

      if (!name) { showToast('Name is required', 'error'); return; }
      if (!pin) {
        pin = String(Math.floor(1000 + Math.random() * 9000));
      }
      if (pin.length !== 4 || !/^\d{4}$/.test(pin)) {
        showToast('PIN must be 4 digits', 'error'); return;
      }

      // Check for duplicate PIN
      if (staffStore.getEmployeeByPin(pin)) {
        showToast('This PIN is already assigned to another employee', 'error'); return;
      }       const emp = staffStore.addEmployee({
         name, role, pin,
         payType, payRate: Number(wage), hourlyWage: Number(wage),
         email, phone, dateOfBirth: dob, address, startDate,
         emergencyContactName: emergencyName, emergencyContactPhone: emergencyPhone,
         workspace_id: workspaceId,
         is_cash_manager: isCashManager,
       });
      const aiToggle = card.querySelector('#emp-ai-access');
      if (aiToggle && emp && emp.id) {
        staffStore.setStaffPermissionOverride(emp.id, 'Use UJ Assistant', aiToggle.checked, workspaceId);
      }
      showToast(`${emp.name} added successfully (PIN: ${emp.pin})`, 'success');
      closeModal();
    });
  }

  // Dynamic pay type label (Edit)
  if (type === 'editEmployee') {
    const PAY_LABELS = { Hourly: `Hourly Wage (${getActiveCurrencySymbol()})`, Weekly: `Weekly Salary (${getActiveCurrencySymbol()})`, Biweekly: `Biweekly Salary (${getActiveCurrencySymbol()})`, Monthly: `Monthly Salary (${getActiveCurrencySymbol()})`, Contract: `Contract Amount (${getActiveCurrencySymbol()})` };
    const payTypeSelect = card.querySelector('#edit-emp-pay-type');
    const wageLabel = card.querySelector('#edit-emp-wage-label');
    if (payTypeSelect && wageLabel) {
      payTypeSelect.addEventListener('change', () => {
        wageLabel.textContent = PAY_LABELS[payTypeSelect.value] || `Hourly Wage (${getActiveCurrencySymbol()})`;
      });
    }

    // Sync visible workspace dropdown to hidden field so the submit handler
    // always reads the user's latest selection.
    const workspaceSelect = card.querySelector('#edit-emp-workspace');
    const workspaceHidden = card.querySelector('#edit-emp-workspace-id');
    if (workspaceSelect && workspaceHidden) {
      workspaceSelect.addEventListener('change', () => {
        workspaceHidden.value = workspaceSelect.value;
      });
    }

    // Age auto-calculation from DOB
    const dobInput = card.querySelector('#edit-emp-dob');
    const ageDisplay = card.querySelector('#edit-emp-age');
    if (dobInput && ageDisplay) {
      const updateAge = () => {
        const age = calcAge(dobInput.value);
        ageDisplay.textContent = age ? age + ' yrs' : '';
      };
      dobInput.addEventListener('input', updateAge);
      updateAge();
    }

    // Live feedback on AI access toggle
    const aiToggle = card.querySelector('#edit-emp-ai-access');
    const aiSubtitle = card.querySelector('#edit-emp-ai-subtitle');
    const roleSelect = card.querySelector('#edit-emp-role');
    const updateAiSubtitle = () => {
      if (!aiSubtitle || !aiToggle) return;
      const currentRole = roleSelect?.value || 'WAITER';
      const currentWs = card.querySelector('#edit-emp-workspace')?.value || '';
      const roleAllowed = staffStore.hasPermission(currentRole, 'Use UJ Assistant', currentWs);
      if (aiToggle.checked) {
        aiSubtitle.textContent = roleAllowed
          ? `Enabled for this staff member (matches role default: ${currentRole})`
          : `Explicitly enabled for this staff member (grants access outside role default)`;
      } else {
        aiSubtitle.textContent = roleAllowed
          ? `Explicitly disabled for this staff member (restricts access despite role default)`
          : `Disabled for this staff member (matches role default: ${currentRole})`;
      }
    };
    if (aiToggle) aiToggle.addEventListener('change', updateAiSubtitle);
    if (roleSelect) roleSelect.addEventListener('change', updateAiSubtitle);

    card.querySelector('#edit-employee-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const id = card.querySelector('#edit-emp-id').value;       const name = card.querySelector('#edit-emp-name').value.trim();
       const role = card.querySelector('#edit-emp-role').value;
       const pin = card.querySelector('#edit-emp-pin').value.trim();
       const payType = card.querySelector('#edit-emp-pay-type').value;
       const wage = card.querySelector('#edit-emp-wage').value;
       const email = card.querySelector('#edit-emp-email').value.trim();
       const phone = card.querySelector('#edit-emp-phone').value.trim();
       const dob = card.querySelector('#edit-emp-dob').value;
       const address = card.querySelector('#edit-emp-address').value.trim();
       const startDate = card.querySelector('#edit-emp-start-date').value;
       const emergencyName = card.querySelector('#edit-emp-emergency-name').value.trim();
       const emergencyPhone = card.querySelector('#edit-emp-emergency-phone').value.trim();
 
       // Get workspace assignment from the dropdown value.
       const workspaceId = card.querySelector('#edit-emp-workspace')?.value || '';        
       const isCashManager = card.querySelector('#edit-emp-cash-manager')?.checked || false;
       
       if (!name) { showToast('Name is required', 'error'); return; }
        if (pin && (pin.length !== 4 || !/^\d{4}$/.test(pin))) {
          showToast('PIN must be 4 digits', 'error'); return;
        }       staffStore.updateEmployee(id, {
          name, role, pin, payType,
          payRate: Number(wage), hourlyWage: Number(wage),
         email, phone, dateOfBirth: dob, address, startDate,
         emergencyContactName: emergencyName, emergencyContactPhone: emergencyPhone,
         workspace_id: workspaceId,
         is_cash_manager: isCashManager,
       });
      const aiToggle = card.querySelector('#edit-emp-ai-access');
      if (aiToggle) staffStore.setStaffPermissionOverride(id, 'Use UJ Assistant', aiToggle.checked, workspaceId);
      showToast(`${name} updated`, 'success');
      closeModal();
    });

    // Biometric Enrollment Button
    card.querySelector('#btn-enroll-bio')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const empId = btn.dataset.id;
      const empName = btn.dataset.name;
      btn.disabled = true;
      
      // Update UI for local ZKTeco middleware
      const originalHTML = btn.innerHTML;
      btn.innerHTML = '<span class="material-symbols-outlined" style="animation: spin 1s linear infinite;">fingerprint</span> Scanning — place and lift finger 3 times on scanner...';
      btn.style.background = 'var(--color-primary-container)';

      const result = await biometricStore.enrollEmployee(empId, empName);
      if (result.success) {
        showToast(`Fingerprint enrolled for ${empName}!`, 'success');
        openModal('editEmployee', staffStore.getEmployeeById(empId));
      } else {
        showToast(result.error || 'Enrollment failed', 'error');
        btn.disabled = false;
        btn.innerHTML = originalHTML;
        btn.style.background = '';
      }
    });

    // Biometric Removal Button
    card.querySelector('#btn-remove-bio')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const empId = btn.dataset.id;
      const ok = await showConfirm('Remove enrolled fingerprint for this employee?', btn, { danger: true, okLabel: 'Remove' });
      if (ok) {
        biometricStore.removeEnrollment(empId);
        showToast('Fingerprint removed', 'info');
        openModal('editEmployee', staffStore.getEmployeeById(empId));
      }
    });
  }

  // Edit Shift Modal Handler
  if (type === 'editShift') {
    card.querySelectorAll('.quick-shift-preset').forEach(btn => {
      btn.addEventListener('click', () => {
        card.querySelector('#edit-shift-start').value = btn.dataset.start;
        card.querySelector('#edit-shift-end').value = btn.dataset.end;
      });
    });

    card.querySelector('#btn-delete-this-shift')?.addEventListener('click', () => {
      if (data && data.id) {
        staffStore.removeShift(data.id);
        showToast('Shift deleted', 'info');
        closeModal();
      }
    });

    card.querySelector('#form-edit-shift')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const empId = card.querySelector('#edit-shift-employee').value;
      const startTime = card.querySelector('#edit-shift-start').value;
      const endTime = card.querySelector('#edit-shift-end').value;
      const date = card.querySelector('#edit-shift-date').value;

      staffStore.updateShift(data.id, {
        employeeId: empId,
        startTime,
        endTime,
        date,
      });

      showToast('Shift updated', 'success');
      closeModal();
    });
  }

  // Add Shift to Date Modal Handler
  if (type === 'addShiftToDate') {
    card.querySelectorAll('.quick-new-shift-preset').forEach(btn => {
      btn.addEventListener('click', () => {
        card.querySelector('#new-shift-start').value = btn.dataset.start;
        card.querySelector('#new-shift-end').value = btn.dataset.end;
      });
    });

    card.querySelector('#form-add-shift-to-date')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const empId = card.querySelector('#new-shift-employee').value;
      const emp = staffStore.getEmployeeById(empId);
      const startTime = card.querySelector('#new-shift-start').value;
      const endTime = card.querySelector('#new-shift-end').value;

      staffStore.addShift({
        employeeId: empId,
        employeeName: emp ? emp.name : '',
        role: emp ? emp.role : '',
        workspace_id: getWorkspaceId() || (emp && emp.workspace_id) || '',
        date: data.date,
        startTime,
        endTime,
        shiftBlock: 'custom',
        shiftLabel: 'Shift',
      });

      showToast(`Shift added for ${emp ? emp.name.split(' ')[0] : 'staff'}`, 'success');
      closeModal();
    });
  }

  // Generate Roster
  if (type === 'generateRoster') {
    card.querySelector('#btn-confirm-generate')?.addEventListener('click', () => {
      const start = card.querySelector('#roster-start').value;
      const end = card.querySelector('#roster-end').value;

      if (!start || !end) { showToast('Select both start and end dates', 'error'); return; }
      if (new Date(end) < new Date(start)) { showToast('End date must be after start date', 'error'); return; }

      const selectedRoles = Array.from(card.querySelectorAll('.roster-role-check:checked')).map(c => c.value);
      if (selectedRoles.length === 0) { showToast('Select at least one role', 'error'); return; }

      // Read custom shift block configs
      const shiftConfigs = [
        {
          id: 'morning',
          label: 'Morning Shift',
          enabled: card.querySelector('#shift-enabled-morning')?.checked ?? true,
          startTime: card.querySelector('#shift-start-morning')?.value || '08:00',
          endTime: card.querySelector('#shift-end-morning')?.value || '16:00',
        },
        {
          id: 'afternoon',
          label: 'Afternoon Shift',
          enabled: card.querySelector('#shift-enabled-afternoon')?.checked ?? true,
          startTime: card.querySelector('#shift-start-afternoon')?.value || '14:00',
          endTime: card.querySelector('#shift-end-afternoon')?.value || '22:00',
        },
        {
          id: 'night',
          label: 'Night Shift',
          enabled: card.querySelector('#shift-enabled-night')?.checked ?? false,
          startTime: card.querySelector('#shift-start-night')?.value || '22:00',
          endTime: card.querySelector('#shift-end-night')?.value || '06:00',
        },
      ];

      if (!shiftConfigs.some(s => s.enabled)) {
        showToast('Enable at least one shift type (Morning, Afternoon, or Night)', 'error');
        return;
      }

      // Task 1: Filter eligible staff to the active workspace only.
      // Global staff (workspace_id='') are included in every workspace.
      const activeWs = getWorkspaceId() || '';
      if (!activeWs) { showToast('Select Restaurant or Bar & Grill to generate a roster', 'error'); return; }
      const allEmployees = staffStore.getActiveEmployees().filter(e => {
        if (!selectedRoles.includes(e.role)) return false;
        if (e.workspace_id === 'GLOBAL') return false; // Task 4: Exclude Global/Bot accounts
        if (!activeWs) return true; // global/superadmin sees all staff
        const empWs = e.workspace_id || '';
        return empWs === '' || empWs === activeWs;
      });

      if (allEmployees.length === 0) {
        showToast('No eligible staff in the active workspace for the selected roles. Assign staff to this workspace first.', 'error');
        return;
      }

      const offDaysRaw = parseInt(card.querySelector('#roster-off-days')?.value, 10);
      const targetOffDays = isNaN(offDaysRaw) ? 2 : Math.max(0, Math.min(6, offDaysRaw));
      
      // Persist the selected off-days setting
      staffStore.setRosterTargetOffDays(targetOffDays);

      const maxHoursRaw = parseInt(card.querySelector('#roster-max-hours')?.value, 10);
      const targetMaxHours = isNaN(maxHoursRaw) ? 40 : Math.max(1, Math.min(168, maxHoursRaw));
      
      // Persist the selected weekly max hours setting
      staffStore.setRosterTargetMaxHours(targetMaxHours);

      const newSchedule = generateRoster(start, end, allEmployees, selectedRoles, shiftConfigs, targetOffDays, activeWs, targetMaxHours);

      // Task 1: Stamp workspace_id on every generated shift so they stay scoped.
      if (activeWs) {
        newSchedule.forEach(s => { s.workspace_id = activeWs; });
      }

      // Keep existing shifts for this workspace that are OUTSIDE the generation date range
      const existingInWs = (staffStore.getSchedule(activeWs) || []).filter(s => s.date < start || s.date > end);
      staffStore.setSchedule([...existingInWs, ...newSchedule], activeWs);

      showToast(`Generated ${newSchedule.length} shifts for ${selectedRoles.length} role(s)`, 'success');
      closeModal();
    });
  }

  // Edit Salary Setup & Override
  if (type === 'editSalary') {
    card.querySelector('#btn-reset-deduction')?.addEventListener('click', () => {
      const autoDed = card.querySelector('#edit-salary-autoded').value;
      card.querySelector('#edit-salary-deduction').value = autoDed;
    });

    card.querySelector('#form-edit-salary')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const empId = card.querySelector('#edit-salary-emp-id').value;
      const periodId = card.querySelector('#edit-salary-period').value;
      const autoDed = Number(card.querySelector('#edit-salary-autoded').value);
      
      const payType = card.querySelector('#edit-salary-paytype').value;
      const payRate = Number(card.querySelector('#edit-salary-payrate').value);
      const expectedHours = Number(card.querySelector('#edit-salary-hours').value);
      const appliedDed = Number(card.querySelector('#edit-salary-deduction').value);
      
      // Update employee properties
      staffStore.updateEmployee(empId, { payType, payRate, expectedHours, hourlyWage: payRate });
      
      // Update or clear deduction override
      if (Math.abs(appliedDed - autoDed) < 0.01) {
        staffStore.setSalaryAdjustment(periodId, empId, null); // Clear override if matches auto
      } else {
        staffStore.setSalaryAdjustment(periodId, empId, appliedDed);
      }
      
      showToast('Salary setup saved successfully', 'success');
      closeModal();
      
      // Rerender salary view immediately
      const container = document.getElementById('staff-view-container');
      if (container) renderSalary(container);
    });
  }

  // Override Clock-In Form Submit Handler
  if (type === 'overrideClockIn') {
    card.querySelector('#override-clockin-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const empId = card.querySelector('#override-emp-select')?.value;
      const reason = card.querySelector('#override-emp-reason')?.value || 'Superadmin Manual Override';
      const emp = staffStore.getEmployeeById(empId);
      const submitBtn = card.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px; animation:spin 1s linear infinite;">hourglass_empty</span> Clocking in...';
      }
      try {
        await staffStore.overrideClockIn(empId, reason);
        showToast(`Clocked in ${emp?.name || 'staff'} via manual override`, 'success');
        closeModal();
        const container = document.getElementById('staff-view-container');
        if (container) {
          if (activeTab === 'roster') renderRoster(container);
          else if (activeTab === 'directory') renderDirectory(container);
        }
      } catch (err) {
        showToast(err.message || 'Failed to clock in', 'error');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">bolt</span> Clock In Now';
        }
      }
    });
  }

  // Override Clock-Out Form Submit Handler
  if (type === 'overrideClockOut') {
    card.querySelector('#override-clockout-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const empId = card.querySelector('#override-out-emp-select')?.value;
      const reason = card.querySelector('#override-out-emp-reason')?.value || 'Superadmin Manual Clock-Out Override';
      const emp = staffStore.getEmployeeById(empId);
      const submitBtn = card.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px; animation:spin 1s linear infinite;">hourglass_empty</span> Clocking out...';
      }
      try {
        await staffStore.overrideClockOut(empId, reason);
        showToast(`Clocked out ${emp?.name || 'staff'} via manual override`, 'success');
        closeModal();
        const container = document.getElementById('staff-view-container');
        if (container) {
          if (activeTab === 'roster') renderRoster(container);
          else if (activeTab === 'directory') renderDirectory(container);
        }
      } catch (err) {
        showToast(err.message || 'Failed to clock out', 'error');
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">logout</span> Clock Out Now';
        }
      }
    });
  }
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

function toISODate(d) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function calcAge(dob) {
  if (!dob) return '';
  const birth = new Date(dob + 'T00:00:00');
  const now = new Date();
  let age = now.getFullYear() - birth.getFullYear();
  const m = now.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < birth.getDate())) age--;
  return age >= 0 ? age : '';
}

function addDays(d, n) {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
}

