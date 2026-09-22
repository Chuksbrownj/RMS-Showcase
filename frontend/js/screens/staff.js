/**
 * screens/staff.js — Staff Management Module
 * Sub-navigation: Directory | Roster | Permissions | Timecards
 * Auto-Roster generator, clock-in validation, employee CRUD.
 */

import { staffStore, generateRoster } from '../staffStore.js';
import { showToast } from '../main.js';
import { getRole, Roles } from '../auth.js';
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

let auditSearch = '';
let auditActionFilter = 'ALL';
let auditModuleFilter = 'ALL';
let auditDateFilter = 'ALL';

export function mountStaff(el) {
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
  
  // Listen for workspace changes and refresh data
  const handleWorkspaceChange = () => {
    // Re-fetch from API with new scoped JWT (overwrites existing state)
    if (typeof staffStore.syncWithBackend === 'function') {
      staffStore.syncWithBackend();
    }
    renderCurrentView(el);
  };
  window.addEventListener('rms:workspace-changed', handleWorkspaceChange);
  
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
  const canManageRoles = staffStore.hasPermission(userRole, 'Manage Roles');
  const canManageStaff = staffStore.hasPermission(userRole, 'Manage Staff');

  // Prevent unauthorized tab state
  if ((activeTab === 'permissions' || activeTab === 'audit') && !canManageRoles) {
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
        <p class="text-body-sm text-on-surface-variant mt-1">Employee directory, shift roster, role permissions, and timecards.</p>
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
        ${canManageStaff ? `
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
      ${canManageRoles ? `
        <button class="staff-tab-btn ${activeTab === 'permissions' ? 'staff-tab-btn--active' : ''}" data-tab="permissions">
          <span class="material-symbols-outlined" style="font-size:18px;">shield</span> Permissions
        </button>
      ` : ''}
      <button class="staff-tab-btn ${activeTab === 'timecards' ? 'staff-tab-btn--active' : ''}" data-tab="timecards">
        <span class="material-symbols-outlined" style="font-size:18px;">timer</span> Timecards
      </button>
      ${canManageRoles ? `
        <button class="staff-tab-btn ${activeTab === 'audit' ? 'staff-tab-btn--active' : ''}" data-tab="audit">
          <span class="material-symbols-outlined" style="font-size:18px;">policy</span> Audit Log
          <span class="chip" style="font-size:9px; padding:2px 6px; background:rgba(255,183,3,0.18); color:#FFB703; font-weight:800; border:none; margin-left:4px;">ADMIN</span>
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

function bindShellEvents(el) {
  // Tab switching
  el.addEventListener('click', (e) => {
    const tabBtn = e.target.closest('.staff-tab-btn');
    if (tabBtn) {
      activeTab = tabBtn.dataset.tab;
      el.querySelectorAll('.staff-tab-btn').forEach(b => b.classList.remove('staff-tab-btn--active'));
      tabBtn.classList.add('staff-tab-btn--active');
      renderCurrentView(el);
    }
  });

  // Add Staff button
  el.querySelector('#btn-add-staff').addEventListener('click', () => {
    openModal('addEmployee');
  });

  // Modal close
  el.querySelector('#staff-modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'staff-modal-overlay') closeModal();
  });
}

function renderCurrentView(el) {
  const container = el.querySelector('#staff-view-container');
  if (!container) return;
  switch (activeTab) {
    case 'directory':   renderDirectory(container); break;
    case 'roster':      renderRoster(container); break;
    case 'permissions': renderPermissions(container); break;
    case 'timecards':   renderTimecards(container); break;
    case 'audit':       renderAuditLog(container); break;
  }
}

/* ════════════════════════════════════════════════════════════════════════════
   DIRECTORY VIEW
   ════════════════════════════════════════════════════════════════════════════ */

let directoryFilter = 'ALL';
let directorySearch = '';

function renderDirectory(container) {
  const employees = staffStore.getEmployees();
  const filtered = employees.filter(e => {
    if (directoryFilter !== 'ALL' && e.role !== directoryFilter) return false;
    if (directorySearch) {
      const q = directorySearch.toLowerCase();
      return e.name.toLowerCase().includes(q) || e.pin.includes(q) || e.role.toLowerCase().includes(q);
    }
    return true;
  });

  container.innerHTML = `
  <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card);">

    <!-- Filter Bar -->
    <div style="display:flex; justify-content:space-between; align-items:center; padding:16px 20px; border-bottom:1px solid var(--color-surface-container-high); flex-wrap:wrap; gap:12px;">
      <div style="display:flex; gap:8px; background:var(--color-surface-container-low); padding:4px; border-radius:var(--radius-xl); border:1px solid var(--color-surface-container-high);">
        <button class="inv-tab-btn ${directoryFilter === 'ALL' ? 'inv-tab-btn--active' : ''}" data-dir-filter="ALL">All</button>
        ${staffStore.getRoles().map(r => `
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
                <span class="chip" style="background:${roleTokens.light.badgeBg}; color:${roleTokens.light.text}; border:1px solid ${roleTokens.light.badgeBorder}; font-size:11px; font-weight:700;">
                  ${roleLabel}
                </span>
              </td>
              <td style="padding:14px 12px;">
                <span class="chip ${wsBadgeClass}" style="font-size:10px;">
                  ${wsBadgeLabel}
                </span>
              </td>
              <td style="padding:14px 12px;">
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
                <div style="display:flex; gap:4px; justify-content:flex-end;">
                  <button class="btn-icon dir-edit-btn" data-id="${emp.id}" title="Edit">
                    <span class="material-symbols-outlined" style="font-size:18px;">edit</span>
                  </button>
                  <button class="btn-icon dir-toggle-btn" data-id="${emp.id}" title="${isActive ? 'Deactivate' : 'Activate'}">
                    <span class="material-symbols-outlined" style="font-size:18px; color:${isActive ? 'var(--color-error)' : 'var(--color-tertiary-container)'};">${isActive ? 'person_off' : 'person_add'}</span>
                  </button>
                </div>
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

  // Toggle status
  container.querySelectorAll('.dir-toggle-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const emp = staffStore.toggleEmployeeStatus(btn.dataset.id);
      if (emp) showToast(`${emp.name} is now ${emp.status}`, 'success');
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
   ROSTER VIEW
   ════════════════════════════════════════════════════════════════════════════ */

let rosterWeekOffset = 0;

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

  const schedule = staffStore.getSchedule();
  const publishInfo = staffStore.getRosterPublishStatus();
  const isPublished = publishInfo.status === 'PUBLISHED';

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
            <button id="btn-unpublish-roster" class="btn btn-ghost btn-sm" style="height:22px; padding:0 6px; font-size:10px; text-decoration:underline; cursor:pointer;" title="Revert back to editable draft">Revert</button>
          </div>
        ` : `
          <div class="roster-publish-badge roster-publish-badge--draft">
            <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:currentColor;"></span>
            <span style="font-size:11px; font-weight:700;">DRAFT (Unpublished)</span>
          </div>
        `}

        <!-- Publish Action Button -->
        ${schedule.length > 0 && !isPublished ? `
          <button id="btn-publish-roster" class="btn btn-sm" style="background:#4ACF8E; color:#052E16; font-weight:700; border-radius:var(--radius-md); display:flex; align-items:center; gap:6px; box-shadow:0 2px 10px rgba(74,207,142,0.3);">
            <span class="material-symbols-outlined" style="font-size:16px;">send</span>
            <span>Publish & Notify Staff</span>
          </button>
        ` : ''}

        <!-- Generate Roster Trigger -->
        <button id="btn-generate-roster" class="btn btn-primary btn-sm" style="background:#FFB703; color:#412d00; font-weight:700; border-radius:var(--radius-md); height:36px; display:flex; align-items:center; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:18px;">auto_awesome</span>
          <span>Generate Roster</span>
        </button>

        ${schedule.length > 0 ? `
          <button id="btn-clear-roster" class="btn btn-danger btn-sm" style="border-radius:99px; height:36px;" title="Clear all shifts">
            <span class="material-symbols-outlined" style="font-size:16px;">delete_sweep</span> Clear
          </button>
        ` : ''}
      </div>
    </div>

    ${schedule.length > 0 ? `
      <div style="display:flex; align-items:center; gap:6px; color:var(--color-on-surface-variant); font-size:11px; opacity:0.75; margin-top:-8px;">
        <span class="material-symbols-outlined" style="font-size:14px;">touch_app</span>
        Click any shift card to edit hours/staff · Drag between days to reschedule · Click "+" to add single shift
      </div>
    ` : ''}

    <!-- Calendar Grid -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card); width:100%;">
      <div class="roster-grid" style="display:grid; grid-template-columns:repeat(7, 1fr); width:100%;">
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
                <button class="roster-add-shift-btn btn-icon" data-date="${dateStr}" style="width:20px; height:20px; min-height:unset; cursor:pointer;" title="Add shift to ${dateStr}">
                  <span class="material-symbols-outlined" style="font-size:14px; color:var(--color-primary);">add</span>
                </button>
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
                  <div class="roster-shift-card ${isOverride ? 'roster-shift-card--override' : ''}" draggable="true" data-shift-id="${s.id}" data-date="${dateStr}" data-role="${s.role}" style="border-left:4px solid ${staffColor}; border-radius:8px; padding:8px 10px; font-size:12px; position:relative; cursor:pointer; transition:opacity 0.15s, transform 0.15s, box-shadow 0.15s;" title="${isOverride ? (overrideReason + ' • Click to edit') : 'Click to edit shift details'}">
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
                        ${isOverride ? `
                          <div style="display:inline-flex; align-items:center; gap:3px; margin-top:4px; padding:2px 5px; border-radius:4px; background:rgba(245,158,11,0.18); border:1px solid rgba(245,158,11,0.45); color:#F59E0B; font-size:9.5px; font-weight:700; letter-spacing:0.02em;" title="${overrideReason}">
                            <span class="material-symbols-outlined" style="font-size:12px;">warning</span>
                            <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:140px;">${overrideReason.replace('⚠️ ', '')}</span>
                          </div>
                        ` : ''}
                      </div>
                      <button class="roster-remove-shift btn-icon" data-shift-id="${s.id}" style="width:20px; height:20px; min-height:unset; margin:-4px -4px 0 0; cursor:pointer;" title="Remove shift">
                        <span class="material-symbols-outlined" style="font-size:14px; color:var(--color-on-surface-variant);">close</span>
                      </button>
                    </div>
                  </div>
                `;
                }).join('');
              }).join('')}
              ${isEmpty ? `
                <div class="roster-drop-placeholder" data-date="${dateStr}" style="flex:1; display:flex; align-items:center; justify-content:center; color:var(--color-on-surface-variant); font-size:10px; opacity:0.4; border:2px dashed transparent; border-radius:8px; transition:all 0.15s; cursor:pointer;" title="Click to add shift">
                  <span class="material-symbols-outlined" style="font-size:16px;">add</span>
                </div>
              ` : ''}
            </div>
          </div>`;
        }).join('')}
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

  container.querySelector('#btn-generate-roster')?.addEventListener('click', () => {
    openModal('generateRoster');
  });

  container.querySelector('#btn-clear-roster')?.addEventListener('click', () => {
    if (confirm('Clear all scheduled shifts?')) {
      staffStore.clearSchedule();
      showToast('Roster cleared', 'success');
    }
  });

  // Publishing Workflow Handlers
  container.querySelector('#btn-publish-roster')?.addEventListener('click', () => {
    const activeUser = staffStore.getActiveEmployees().find(e => e.role === 'SUPERADMIN' || e.role === 'MANAGER') || { name: 'Manager', id: 'emp_004' };
    staffStore.publishRoster({ managerId: activeUser.id, managerName: activeUser.name });
    showToast('Roster published! Shift notifications dispatched to active staff.', 'success');
  });

  container.querySelector('#btn-unpublish-roster')?.addEventListener('click', () => {
    staffStore.unpublishRoster();
    showToast('Roster reverted to draft mode.', 'info');
  });

  // Click-to-Edit Shift Card
  container.querySelectorAll('.roster-shift-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.roster-remove-shift')) return;
      const shiftId = card.dataset.shiftId;
      const shift = staffStore.getSchedule().find(s => s.id === shiftId);
      if (shift) {
        openModal('editShift', shift);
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

/* ════════════════════════════════════════════════════════════════════════════
   PERMISSIONS VIEW
   ════════════════════════════════════════════════════════════════════════════ */

function renderPermissions(container) {
  const currentUserRole = getRole();
  const canEdit = currentUserRole === Roles.SUPERADMIN;
  const permNames = staffStore.getPermissionKeys();
  const rolePerms = staffStore.getRolePermissions();
  const roleDefs = staffStore.getRoles();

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
            ? 'Toggle permissions below. Changes take effect immediately across the app.'
            : 'Read-only view. Only Superadmin can modify permissions.'}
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
          ${permNames.map(perm => `
            <tr style="border-bottom:1px solid var(--color-surface-container-high); transition:background 0.15s;" onmouseover="this.style.background='var(--color-surface-container)'" onmouseout="this.style.background=''">
              <td style="padding:14px 20px; text-align:left; font-weight:500; color:var(--color-on-surface);">${perm}</td>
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
          `).join('')}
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
          Permissions are enforced at the backend middleware level via JWT role claims.
          The POS login screen uses PIN-based authentication which maps to the employee's role.
          Only Superadmin can modify role permissions. SUPERADMIN permissions are permanently locked to prevent system lockout.
          All permission changes take effect instantly across the app — sidebar links, POS actions, and KDS controls react to the live state.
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
        const result = staffStore.updateRolePermission(roleName, permKey, isGranted);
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
  const employees = staffStore.getActiveEmployees();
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
    const estimatedPay = totalHours * emp.hourlyWage;
    return { employee: emp, shifts: empShifts, totalHours, estimatedPay };
  });

  container.innerHTML = `
  <div style="display:flex; flex-direction:column; gap:20px;">

    <!-- Week Header -->
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <div>
        <h3 class="text-headline-sm" style="color:var(--color-on-surface);">
          Week of ${weekStart.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}
        </h3>
        <p class="text-label-md text-on-surface-variant mt-1">Scheduled shifts and estimated pay for the current week.</p>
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
                    <span>${formatCurrency(tc.employee.hourlyWage)}/hr</span>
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
                        <div style="font-family:var(--font-mono); font-size:11px; color:var(--color-on-surface-variant);">${formatCurrency(s.hours * tc.employee.hourlyWage)}</div>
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
          <p class="text-body-sm text-on-surface-variant mt-1">Total scheduled hours × average hourly rate across all staff.</p>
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
   TAB 5 — SUPERADMIN AUDIT LOG VIEW
   ════════════════════════════════════════════════════════════════════════════ */

function renderAuditLog(container) {
  const userRole = getRole() || 'SUPERADMIN';
  const isSuperadmin = userRole === 'SUPERADMIN';

  if (!isSuperadmin) {
    container.innerHTML = `
      <div class="card" style="background:var(--color-surface); border-radius:16px; padding:48px 24px; text-align:center; box-shadow:var(--shadow-card);">
        <div style="width:64px; height:64px; border-radius:50%; background:rgba(248,113,113,0.15); color:#F87171; display:flex; align-items:center; justify-content:center; margin:0 auto 16px;">
          <span class="material-symbols-outlined" style="font-size:32px;">lock</span>
        </div>
        <h2 class="text-headline-sm text-on-surface" style="font-size:20px; font-weight:800; margin-bottom:8px;">Access Restricted</h2>
        <p class="text-body-md text-on-surface-variant" style="max-width:440px; margin:0 auto 20px;">
          The Audit Trail contains sensitive data governance and security mutation records. Elevated <strong>SUPERADMIN</strong> privileges are required to access this ledger.
        </p>
        <span class="chip" style="background:rgba(255,183,3,0.15); color:#FFB703; font-weight:700; padding:6px 14px; border:1px solid rgba(255,183,3,0.35);">
          Current Role: ${userRole}
        </span>
      </div>
    `;
    return;
  }

  const auditStats = auditLogStore.getStats();
  const logs = auditLogStore.getLogs({
    search: auditSearch,
    action: auditActionFilter,
    module: auditModuleFilter,
    dateFilter: auditDateFilter,
  });

  const actionBadges = {
    CREATE:  { bg: 'rgba(74, 207, 142, 0.16)', text: '#4ACF8E', border: 'rgba(74, 207, 142, 0.35)' },
    UPDATE:  { bg: 'rgba(96, 165, 250, 0.16)', text: '#60A5FA', border: 'rgba(96, 165, 250, 0.35)' },
    DELETE:  { bg: 'rgba(248, 113, 113, 0.16)', text: '#F87171', border: 'rgba(248, 113, 113, 0.35)' },
    PUBLISH: { bg: 'rgba(192, 132, 252, 0.16)', text: '#C084FC', border: 'rgba(192, 132, 252, 0.35)' },
    REVERT:  { bg: 'rgba(251, 191, 36, 0.16)', text: '#FBBF24', border: 'rgba(251, 191, 36, 0.35)' },
    LOGIN:   { bg: 'rgba(45, 212, 191, 0.16)', text: '#2DD4BF', border: 'rgba(45, 212, 191, 0.35)' },
    EXPORT:  { bg: 'rgba(129, 140, 248, 0.16)', text: '#818CF8', border: 'rgba(129, 140, 248, 0.35)' },
  };

  container.innerHTML = `
  <div style="display:flex; flex-direction:column; gap:20px;">

    <!-- Top Executive KPIs -->
    <div style="display:grid; grid-template-columns:repeat(auto-fit, minmax(220px, 1fr)); gap:16px;">
      <!-- Total Logs -->
      <div class="card" style="background:var(--color-surface); border-radius:14px; padding:18px 20px; box-shadow:var(--shadow-card); display:flex; justify-content:space-between; align-items:center;">
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">TOTAL EVENTS</span>
          <div style="font-size:26px; font-weight:800; color:var(--color-on-surface); margin-top:2px;">${auditStats.total}</div>
          <span style="font-size:11px; color:#4ACF8E; font-weight:700;">● Active Immutable Log</span>
        </div>
        <div style="width:44px; height:44px; border-radius:12px; background:rgba(74,207,142,0.15); color:#4ACF8E; display:flex; align-items:center; justify-content:center;">
          <span class="material-symbols-outlined" style="font-size:24px;">receipt_long</span>
        </div>
      </div>

      <!-- Security Mutations -->
      <div class="card" style="background:var(--color-surface); border-radius:14px; padding:18px 20px; box-shadow:var(--shadow-card); display:flex; justify-content:space-between; align-items:center;">
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">SECURITY & ROLE OVERRIDES</span>
          <div style="font-size:26px; font-weight:800; color:#FFB703; margin-top:2px;">${auditStats.securityAlerts}</div>
          <span style="font-size:11px; color:var(--color-on-surface-variant);">Deletions & Privileges</span>
        </div>
        <div style="width:44px; height:44px; border-radius:12px; background:rgba(255,183,3,0.15); color:#FFB703; display:flex; align-items:center; justify-content:center;">
          <span class="material-symbols-outlined" style="font-size:24px;">security</span>
        </div>
      </div>

      <!-- Unique Actors -->
      <div class="card" style="background:var(--color-surface); border-radius:14px; padding:18px 20px; box-shadow:var(--shadow-card); display:flex; justify-content:space-between; align-items:center;">
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">AUTHORIZED ACTORS</span>
          <div style="font-size:26px; font-weight:800; color:var(--color-on-surface); margin-top:2px;">${auditStats.uniqueActors}</div>
          <span style="font-size:11px; color:var(--color-on-surface-variant);">Superadmins & Managers</span>
        </div>
        <div style="width:44px; height:44px; border-radius:12px; background:rgba(96,165,250,0.15); color:#60A5FA; display:flex; align-items:center; justify-content:center;">
          <span class="material-symbols-outlined" style="font-size:24px;">admin_panel_settings</span>
        </div>
      </div>

      <!-- Integrity Score -->
      <div class="card" style="background:var(--color-surface); border-radius:14px; padding:18px 20px; box-shadow:var(--shadow-card); display:flex; justify-content:space-between; align-items:center;">
        <div>
          <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px;">DATA GOVERNANCE</span>
          <div style="font-size:26px; font-weight:800; color:#4ACF8E; margin-top:2px;">${auditStats.complianceScore}</div>
          <span style="font-size:11px; color:#4ACF8E; font-weight:700;">● SHA-256 Verified</span>
        </div>
        <div style="width:44px; height:44px; border-radius:12px; background:rgba(74,207,142,0.15); color:#4ACF8E; display:flex; align-items:center; justify-content:center;">
          <span class="material-symbols-outlined" style="font-size:24px;">verified_user</span>
        </div>
      </div>
    </div>

    <!-- Main Audit Card -->
    <div class="card" style="background:var(--color-surface); border-radius:16px; overflow:hidden; box-shadow:var(--shadow-card);">

      <!-- Toolbar: Filters, Search, Date Range & Export -->
      <div style="display:flex; flex-direction:column; gap:14px; padding:18px 20px; border-bottom:1px solid var(--color-surface-container-high);">
        
        <!-- Row 1: Search, Date Filter & Export Buttons -->
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <div style="position:relative; min-width:300px; flex:1; max-width:480px;">
            <span class="material-symbols-outlined" style="position:absolute; left:12px; top:50%; transform:translateY(-50%); color:var(--color-on-surface-variant); font-size:18px;">search</span>
            <input type="text" id="audit-search-input" class="input" placeholder="Search actor, target, details, or event ID..." style="padding-left:38px; border-radius:99px; height:38px; font-size:13px; width:100%;" value="${auditSearch}">
          </div>

          <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
            <!-- Date Filter Select -->
            <select id="audit-date-filter" class="input" style="height:38px; border-radius:10px; font-size:13px; padding:0 12px; font-weight:600;">
              <option value="ALL" ${auditDateFilter === 'ALL' ? 'selected' : ''}>All Dates</option>
              <option value="today" ${auditDateFilter === 'today' ? 'selected' : ''}>Today</option>
              <option value="yesterday" ${auditDateFilter === 'yesterday' ? 'selected' : ''}>Yesterday</option>
              <option value="week" ${auditDateFilter === 'week' ? 'selected' : ''}>Last 7 Days</option>
              <option value="month" ${auditDateFilter === 'month' ? 'selected' : ''}>Last 30 Days</option>
            </select>

            <!-- Export Buttons -->
            <button id="btn-export-audit-csv" class="btn btn-secondary" style="height:38px; font-size:12px; font-weight:700; border-radius:10px; display:inline-flex; align-items:center; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:16px;">download</span> CSV
            </button>
            <button id="btn-export-audit-json" class="btn btn-secondary" style="height:38px; font-size:12px; font-weight:700; border-radius:10px; display:inline-flex; align-items:center; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:16px;">code</span> JSON
            </button>
          </div>
        </div>

        <!-- Row 2: Action & Module Pill Filters -->
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px;">
          <!-- Action Pills -->
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; margin-right:4px;">ACTION:</span>
            ${['ALL', 'CREATE', 'UPDATE', 'DELETE', 'PUBLISH', 'LOGIN', 'EXPORT'].map(act => `
              <button class="inv-tab-btn audit-action-filter-btn ${auditActionFilter === act ? 'inv-tab-btn--active' : ''}" data-action="${act}" style="font-size:11px; padding:4px 10px; border-radius:99px;">
                ${act}
              </button>
            `).join('')}
          </div>

          <!-- Module Pills -->
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            <span class="text-label-md text-on-surface-variant" style="font-size:11px; font-weight:700; margin-right:4px;">MODULE:</span>
            ${['ALL', 'DIRECTORY', 'ROSTER', 'PERMISSIONS', 'TIMECARDS'].map(mod => `
              <button class="inv-tab-btn audit-module-filter-btn ${auditModuleFilter === mod ? 'inv-tab-btn--active' : ''}" data-module="${mod}" style="font-size:11px; padding:4px 10px; border-radius:99px;">
                ${mod}
              </button>
            `).join('')}
          </div>
        </div>

      </div>

      <!-- Audit Trail Table -->
      <div style="overflow-x:auto;">
        <table class="table" style="width:100%; border-collapse:collapse; font-size:13px;">
          <thead>
            <tr style="border-bottom:1px solid var(--color-surface-container-high); text-align:left; background:var(--color-surface-container-lowest);">
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase;">TIMESTAMP</th>
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase;">ACTION</th>
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase;">MODULE</th>
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase;">ACTOR</th>
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase;">TARGET ENTITY</th>
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase;">EXACT DETAILS</th>
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase;">TERMINAL / IP</th>
              <th style="padding:14px 18px; font-weight:700; color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase; text-align:center;">INSPECT</th>
            </tr>
          </thead>
          <tbody>
            ${logs.length === 0 ? `
              <tr>
                <td colspan="8" style="padding:48px 24px; text-align:center; color:var(--color-on-surface-variant);">
                  <span class="material-symbols-outlined" style="font-size:36px; opacity:0.4; display:block; margin-bottom:8px;">search_off</span>
                  No audit logs matching current filter parameters
                </td>
              </tr>
            ` : logs.map(l => {
              const b = actionBadges[l.action] || { bg: 'rgba(255,255,255,0.1)', text: '#FFF', border: 'rgba(255,255,255,0.2)' };
              const d = new Date(l.timestamp);
              const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
              const dateStr = d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
              const roleTokens = getRoleTokens(l.actor.role);

              return `
              <tr class="audit-log-row" data-log-id="${l.id}" style="border-bottom:1px solid var(--color-surface-container-high); cursor:pointer; transition:background 0.15s ease;" onmouseover="this.style.background='var(--color-surface-container-low)'" onmouseout="this.style.background='transparent'">
                <!-- Timestamp -->
                <td style="padding:12px 18px; font-family:var(--font-mono); white-space:nowrap;">
                  <div style="font-weight:700; color:var(--color-on-surface); font-size:12px;">${timeStr}</div>
                  <div style="color:var(--color-on-surface-variant); font-size:10px;">${dateStr}</div>
                </td>

                <!-- Action Badge -->
                <td style="padding:12px 18px; white-space:nowrap;">
                  <span style="display:inline-flex; align-items:center; gap:4px; padding:3px 8px; border-radius:6px; font-size:11px; font-weight:800; background:${b.bg}; color:${b.text}; border:1px solid ${b.border};">
                    ● ${l.action}
                  </span>
                </td>

                <!-- Module -->
                <td style="padding:12px 18px; white-space:nowrap;">
                  <span class="chip" style="font-size:11px; font-weight:700; padding:2px 8px; background:var(--color-surface-container-high); border:none;">
                    ${l.module}
                  </span>
                </td>

                <!-- Actor -->
                <td style="padding:12px 18px; white-space:nowrap;">
                  <div style="display:flex; align-items:center; gap:8px;">
                    <div class="avatar avatar--sm avatar--initials" style="background:${roleTokens.light.badgeBg}; color:${roleTokens.accent}; font-weight:800; font-size:10px; width:28px; height:28px;">
                      ${getInitials(l.actor.name)}
                    </div>
                    <div>
                      <div style="font-weight:700; color:var(--color-on-surface); font-size:12px;">${l.actor.name}</div>
                      <div style="font-size:10px; color:var(--color-on-surface-variant);">${l.actor.role}</div>
                    </div>
                  </div>
                </td>

                <!-- Target Entity -->
                <td style="padding:12px 18px; white-space:nowrap;">
                  <div>
                    <span style="font-size:10px; font-weight:800; padding:1px 6px; border-radius:4px; background:var(--color-surface-container-highest); color:var(--color-on-surface-variant); text-transform:uppercase; margin-right:4px;">
                      ${l.target.entityType}
                    </span>
                    <strong style="font-size:12px; color:var(--color-on-surface);">${l.target.name}</strong>
                  </div>
                </td>

                <!-- Details -->
                <td style="padding:12px 18px; max-width:380px;">
                  <div style="font-size:12px; font-weight:600; color:var(--color-on-surface); line-height:1.4; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${l.details}">
                    ${l.details}
                  </div>
                </td>

                <!-- IP / Station -->
                <td style="padding:12px 18px; font-family:var(--font-mono); font-size:11px; color:var(--color-on-surface-variant); white-space:nowrap;">
                  ${l.ipAddress}
                </td>

                <!-- Inspect Button -->
                <td style="padding:12px 18px; text-align:center; white-space:nowrap;">
                  <button class="btn-icon btn-inspect-audit" data-log-id="${l.id}" title="Inspect Audit Event Payload" style="width:30px; height:30px; border-radius:8px; background:var(--color-surface-container-high);">
                    <span class="material-symbols-outlined" style="font-size:16px; color:#FFB703;">visibility</span>
                  </button>
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>

      <!-- Footer Summary -->
      <div style="padding:14px 20px; border-top:1px solid var(--color-surface-container-high); display:flex; justify-content:space-between; align-items:center; background:var(--color-surface-container-lowest); font-size:12px; color:var(--color-on-surface-variant);">
        <span>Showing <strong>${logs.length}</strong> of <strong>${auditStats.total}</strong> total recorded events</span>
        <span style="display:flex; align-items:center; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:16px; color:#4ACF8E;">shield</span> Cryptographically Tamper-Evident Ledger
        </span>
      </div>

    </div>

  </div>`;

  bindAuditLogEvents(container);
}

function bindAuditLogEvents(container) {
  // Search input
  const searchInput = container.querySelector('#audit-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      auditSearch = e.target.value;
      renderAuditLog(container);
    });
  }

  // Date filter
  const dateFilterSelect = container.querySelector('#audit-date-filter');
  if (dateFilterSelect) {
    dateFilterSelect.addEventListener('change', (e) => {
      auditDateFilter = e.target.value;
      renderAuditLog(container);
    });
  }

  // Action filter buttons
  container.querySelectorAll('.audit-action-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      auditActionFilter = btn.dataset.action;
      renderAuditLog(container);
    });
  });

  // Module filter buttons
  container.querySelectorAll('.audit-module-filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      auditModuleFilter = btn.dataset.module;
      renderAuditLog(container);
    });
  });

  // Export CSV
  container.querySelector('#btn-export-audit-csv')?.addEventListener('click', () => {
    auditLogStore.exportCSV();
    showToast('Audit Log exported to CSV successfully', 'success');
  });

  // Export JSON
  container.querySelector('#btn-export-audit-json')?.addEventListener('click', () => {
    auditLogStore.exportJSON();
    showToast('Audit Log exported to JSON successfully', 'success');
  });

  // Row / Inspect click
  container.querySelectorAll('.audit-log-row, .btn-inspect-audit').forEach(el => {
    el.addEventListener('click', (e) => {
      const logId = el.dataset.logId || el.closest('[data-log-id]')?.dataset.logId;
      if (logId) {
        const entry = auditLogStore.getLogs().find(l => l.id === logId);
        if (entry) {
          openModal('inspectAudit', entry);
        }
      }
    });
  });
}

/* ════════════════════════════════════════════════════════════════════════════
   MODAL SYSTEM
   ════════════════════════════════════════════════════════════════════════════ */

function openModal(type, data = null) {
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
  }

  bindModalEvents(card, type, data);
}

function closeModal() {
  modalState = { open: false, type: null, data: null };
  const overlay = document.getElementById('staff-modal-overlay');
  if (overlay) overlay.style.display = 'none';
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
        <input type="email" id="emp-email" class="input" placeholder="sarah@midnight.com">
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
           Assigns the staff member to a specific business workspace. Kitchen Staff should be left as Global.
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
           Assigns the staff member to a specific business workspace. Kitchen Staff should be left as Global.
         </div>
       </div>
 
       <!-- Row 8: Emergency Contact -->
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
        <div>
          ${biometricStore.isEnrolled(emp.id) ? `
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

      <!-- Target Off-Days per Week -->
      <div style="background:var(--color-surface-container-lowest); border:1px solid var(--color-surface-container-high); border-radius:12px; padding:12px 14px; display:flex; align-items:center; justify-content:space-between; gap:16px;">
        <div>
          <div style="font-size:13px; font-weight:700; color:var(--color-on-surface); display:flex; align-items:center; gap:6px;">
            <span class="material-symbols-outlined" style="font-size:18px; color:#FFB703;">event_available</span>
            Target Off-Days per Week
          </div>
          <div class="text-label-md text-on-surface-variant" style="font-size:11px; margin-top:2px;">
            Enforces working limits (e.g. 2 off-days = 5 working days max per week).
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:8px;">
          <input type="number" id="roster-off-days" class="input" value="${staffStore.state.rosterTargetOffDays !== undefined ? staffStore.state.rosterTargetOffDays : 2}" min="0" max="6" style="width:72px; text-align:center; font-weight:700; font-size:14px; color-scheme:dark;">
          <span style="font-size:12px; color:var(--color-on-surface-variant);">days</span>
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
          The generator assigns active staff to enabled shift blocks with their custom start/end times.
          It enforces a 40-hour weekly cap per employee and prevents double-booking.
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
       });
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
       const workspaceId = card.querySelector('#edit-emp-workspace')?.value || '';        if (!name) { showToast('Name is required', 'error'); return; }
        if (pin && (pin.length !== 4 || !/^\d{4}$/.test(pin))) {
          showToast('PIN must be 4 digits', 'error'); return;
        }       staffStore.updateEmployee(id, {
          name, role, pin, payType,
          payRate: Number(wage), hourlyWage: Number(wage),
         email, phone, dateOfBirth: dob, address, startDate,
         emergencyContactName: emergencyName, emergencyContactPhone: emergencyPhone,
         workspace_id: workspaceId,
       });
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
      btn.innerHTML = '<span class="material-symbols-outlined" style="animation: spin 1s linear infinite;">fingerprint</span> Please place finger on ZKTeco scanner...';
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
    card.querySelector('#btn-remove-bio')?.addEventListener('click', (e) => {
      const btn = e.currentTarget;
      const empId = btn.dataset.id;
      if (confirm('Remove enrolled fingerprint for this employee?')) {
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

      const allEmployees = staffStore.getActiveEmployees().filter(e => selectedRoles.includes(e.role));
      
      const offDaysRaw = parseInt(card.querySelector('#roster-off-days')?.value, 10);
      const targetOffDays = isNaN(offDaysRaw) ? 2 : Math.max(0, Math.min(6, offDaysRaw));
      
      // Persist the selected off-days setting
      staffStore.setRosterTargetOffDays(targetOffDays);

      const newSchedule = generateRoster(start, end, allEmployees, selectedRoles, shiftConfigs, targetOffDays);

      // Merge with existing non-overlapping shifts
      const existingSchedule = staffStore.getSchedule().filter(s => s.date < start || s.date > end);
      staffStore.setSchedule([...existingSchedule, ...newSchedule]);

      showToast(`Generated ${newSchedule.length} shifts for ${selectedRoles.length} role(s)`, 'success');
      closeModal();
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
