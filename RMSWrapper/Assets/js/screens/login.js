/**
 * screens/login.js — Employee PIN Login Screen
 * Design source: employee_pin_login/code.html (UJ Kitchen & Bar Design DNA)
 *
 * Flow:
 *   1. User selector (dropdown list of staff with shift schedule)
 *   2. 4-digit PIN entry with on-screen keypad
 *   3. "Start Shift" → validates shift window → clocks in employee → sets active server → navigates to role home
 */

import { login, defaultScreenForRole, getCurrentUser } from '../auth.js';
import { navigate }                     from '../router.js';
import { showToast, bootstrapApp }      from '../main.js';
import { staffStore }                   from '../staffStore.js';
import { posStore }                     from '../posStore.js';
import { notificationStore }            from '../notificationStore.js';
import { getInitials }                 from '../utils/helpers.js';
import { safeGetStorage } from '../utils/storage.js';

let pin = '';
const PIN_LENGTH = 4;
let isPinAuthenticated = false;

/**
 * Build staff roster from staffStore.
 */
function buildStaffRoster() {
  try {
    const employees = staffStore.getActiveEmployees();
    if (employees.length > 0) {
      return employees.map(e => {
        const todayShifts = staffStore.getScheduleForDate(new Date().toISOString().slice(0, 10))
          .filter(s => s.employeeId === e.id);
        const shiftStr = todayShifts.length > 0
          ? todayShifts.map(s => `${s.startTime} – ${s.endTime}`).join(', ')
          : (e.role === 'SUPERADMIN' ? 'Full Access' : 'No shift today');
        return { 
          name: e.name, 
          shift: shiftStr, 
          pin: e.pin, 
          role: e.role, 
          id: e.id,
          workspace: e.workspace_id || e.workspace || ''
        };
      });
    }
  } catch (err) {
    console.warn('Failed to load staff from store:', err);
  }
  // Never invent staff names/PINs when the roster has not hydrated yet. The
  // old seed list showed a demo superadmin row and a 0000 PIN on fresh APK
  // installs, so users typed a PIN that the real database had never issued. A
  // generic entry makes the backend authenticate by the PIN actually entered.
  return [
    { name: 'Staff Member', shift: 'Enter your PIN', pin: '', role: 'STAFF', id: '', workspace: '' },
  ];
}

let staffRoster = buildStaffRoster();
let selectedStaff = staffRoster[0];

/**
 * Bind the active POS server (cart "Server:" label, order attribution) and the
 * login-screen identity to the staff member the backend JUST authenticated.
 * The JWT is the single source of truth: never fall back to a previously cached
 * or pre-selected profile.
 */
function bindAuthenticatedIdentity() {
  const claims = getCurrentUser();
  if (!claims) return null;
  const identity = {
    id: claims.sub || claims.id || claims.user_id,
    name: claims.name || claims.username || '',
    role: claims.role,
  };
  if (!identity.id || !identity.name) return null;
  posStore.setServer(identity);
  selectedStaff = { ...(selectedStaff || {}), id: identity.id, name: identity.name, role: identity.role };
  return identity;
}

let activeLoginKeydownHandler = null;
let loginClockTimer = null;

function stopLoginClock() {
  if (loginClockTimer) {
    clearInterval(loginClockTimer);
    loginClockTimer = null;
  }
}

/**
 * Live clock in the hero panel (time, date). Self-stops if the login screen
 * is unmounted so no interval leaks across screens.
 */
function startLoginClock(el) {
  stopLoginClock();
  const tick = () => {
    const timeEl = el.querySelector('#login-clock-time');
    const dateEl = el.querySelector('#login-clock-date');
    if (!timeEl || !document.body.contains(timeEl)) {
      stopLoginClock();
      return;
    }
    const now = new Date();
    const h12 = now.getHours() % 12 || 12;
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ampm = now.getHours() >= 12 ? 'PM' : 'AM';
    timeEl.innerHTML = `${String(h12).padStart(2, '0')}:${mm}<span>${ampm}</span>`;
    if (dateEl) {
      dateEl.textContent = now.toLocaleDateString(undefined, {
        weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
      });
    }
  };
  tick();
  loginClockTimer = setInterval(tick, 1000);
}

export function cleanupLoginKeyHandler() {
  stopLoginClock();
  document.body?.classList.remove('rms-login-active');
  if (activeLoginKeydownHandler) {
    window.removeEventListener('keydown', activeLoginKeydownHandler);
    activeLoginKeydownHandler = null;
  }
}

export function mountLogin(el) {
  cleanupLoginKeyHandler();
  document.body?.classList.add('rms-login-active');
  pin = '';
  isPinAuthenticated = false;
  isSubmitting = false;
  staffRoster = buildStaffRoster();
  if (!staffRoster.find(s => s.id === selectedStaff?.id)) {
    selectedStaff = staffRoster[0];
  }
  el.innerHTML = renderLogin();
  bindLoginEvents(el);
  startLoginClock(el);

  // Background sync for external devices / Cloudflare tunnel
  staffStore.syncPublicRoster().then(updated => {
    if (document.getElementById('screen-login')) {
      updateStaffListAndUI(el);
    }
  }).catch(() => {});
}

function updateStaffListAndUI(el) {
  staffRoster = buildStaffRoster();
  const found = staffRoster.find(s => s.id === selectedStaff?.id);
  selectedStaff = found || staffRoster[0] || { name: 'Staff Member', shift: 'Enter your PIN', pin: '', role: 'STAFF', id: '' };

  if (!el) return;
  const nameEl = el.querySelector('#staff-name');
  const shiftEl = el.querySelector('#staff-shift');
  const avatarEl = el.querySelector('#staff-selector .avatar');

  if (isPinAuthenticated) {
    if (nameEl) nameEl.textContent = selectedStaff.name;
    if (shiftEl) shiftEl.textContent = selectedStaff.shift;
    if (avatarEl) {
      avatarEl.textContent = getInitials(selectedStaff.name);
      avatarEl.style.background = '';
      avatarEl.style.color = '';
      avatarEl.classList.add('avatar--initials');
    }
  } else {
    if (nameEl) nameEl.textContent = 'Staff Member';
    if (shiftEl) shiftEl.textContent = 'Authentication Required';
    if (avatarEl) {
      avatarEl.innerHTML = '<span class="material-symbols-outlined" style="font-size:24px;">lock</span>';
      avatarEl.style.background = 'var(--color-surface-container-high)';
      avatarEl.style.color = 'var(--color-on-surface-variant)';
      avatarEl.classList.remove('avatar--initials');
    }
  }
}

/* ── Render ─────────────────────────────────────────────────────────────── */

function renderLogin() {
  return `
  <div class="login-screen-overlay">
    <div class="login-layout">

      <!-- Left: Hero Panel -->
      <section class="login-layout__hero">
        <div style="position:absolute;inset:0;z-index:0;overflow:hidden;">
          <div class="login-hero__bg"></div>
          <div class="login-hero__grid"></div>
          <div class="login-orb login-orb--amber"></div>
          <div class="login-orb login-orb--ember"></div>
          <div class="login-orb login-orb--cream"></div>
          <div class="login-hero__fade"></div>
        </div>

        <!-- Live Clock -->
        <div class="login-hero__clock">
          <div class="login-clock__time" id="login-clock-time">--:--<span id="login-clock-ampm">--</span></div>
          <div class="login-clock__date" id="login-clock-date">&nbsp;</div>
        </div>

        <!-- Brand -->
        <div style="position:relative;z-index:1;max-width:400px;">
          <div style="display:flex;align-items:center;gap:14px;color:var(--color-primary);margin-bottom:20px;">
            <img src="/img/uj-kitchen-bar-logo.png" alt="UJ Kitchen & Bar Logo" style="height:56px;width:auto;object-fit:contain;display:block;flex-shrink:0;filter:drop-shadow(0 0 16px rgba(255,183,3,0.4));">
            <div>
              <div class="login-brand__name">UJ Kitchen &amp; Bar</div>
              <div class="login-brand__tagline">POS &amp; Restaurant Operations</div>
            </div>
          </div>
          <blockquote class="login-brand__quote">
            "Your home of healthy meals and premium entertainment."
          </blockquote>
          <p class="login-brand__welcome">— Welcome to UJ Kitchen &amp; Bar</p>
        </div>
      </section>

      <!-- Right: Auth Panel -->
      <section class="login-layout__panel">
        <div class="login-panel-stack" style="width:100%;max-width:380px;display:flex;flex-direction:column;align-items:center;gap:24px;">

          <!-- Tabs -->
          <div style="display:flex; width:100%; margin-bottom:16px; background:var(--color-surface-container); border-radius:var(--radius-lg); overflow:hidden;" class="login-enter login-enter--1 login-tabs-bar">
            <button id="tab-login" class="auth-tab auth-tab--active">Login to POS</button>
            <button id="tab-timeclock" class="auth-tab">Timeclock</button>
          </div>

          <!-- Header (Hidden in Timeclock mode) -->
          <div id="login-header" style="text-align:center;" class="login-enter login-enter--2">
            <div class="login-lock">
              <span class="material-symbols-outlined login-lock__icon" style="font-size:32px;">lock</span>
            </div>
            <h1 class="login-title">Staff Sign In</h1>
            <p style="font-size:var(--text-body-sm-size);color:var(--color-on-surface-variant);margin-top:6px;">Enter your 4-digit PIN to access the POS.</p>
          </div>

          <!-- Staff Selector (Visible only in Login mode) -->
          <div id="login-staff-selector" style="position:relative;width:100%;" class="login-enter login-enter--3">
            <button id="staff-selector" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:14px 16px;background:var(--color-surface-container-high);border-radius:var(--radius-xl);border:1px solid var(--color-surface-variant);cursor:pointer;transition:background var(--duration-base);" aria-haspopup="listbox">
              <div style="display:flex;align-items:center;gap:14px;">
                <div class="avatar avatar--md avatar--initials" id="staff-avatar">
                  ${isPinAuthenticated ? getInitials(selectedStaff.name) : '<span class="material-symbols-outlined" style="font-size:24px;">lock</span>'}
                </div>
                <div style="text-align:left;">
                  <span style="font-weight:600;color:var(--color-on-surface);display:block;" id="staff-name">${isPinAuthenticated ? selectedStaff.name : 'Staff Member'}</span>
                  <div class="text-label-md" style="color:var(--color-on-surface-variant);margin-top:2px;" id="staff-shift">${isPinAuthenticated ? selectedStaff.shift : 'Authentication Required'}</div>
                </div>
              </div>
              <span class="material-symbols-outlined" style="color:var(--color-on-surface-variant);">expand_more</span>
            </button>

            <!-- Dropdown -->
            <div id="staff-dropdown" style="display:none;position:absolute;top:calc(100% + 8px);left:0;right:0;background:var(--color-surface-container-high);border:1px solid var(--color-surface-bright);border-radius:var(--radius-xl);z-index:50;overflow:hidden;box-shadow:var(--shadow-modal);">
              ${staffRoster.map((s, i) => `
                <button type="button" data-idx="${i}" class="staff-option" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:12px 16px;background:transparent;border:none;cursor:pointer;transition:background var(--duration-fast);text-align:left;">
                  <div style="display:flex;align-items:center;gap:12px;">
                    <div class="avatar avatar--sm avatar--initials">${getInitials(s.name)}</div>
                    <div>
                      <div style="font-size:var(--text-body-sm-size);font-weight:600;color:var(--color-on-surface);">${s.name}</div>
                      <div class="text-label-md" style="color:var(--color-on-surface-variant);">${s.role}</div>
                    </div>
                  </div>
                </button>
              `).join('')}
            </div>
          </div>

          <!-- PIN Entry (Visible only in Login mode) -->
          <div id="login-pin-entry" style="width:100%;" class="login-enter login-enter--4">
            <!-- PIN Dots -->
            <div style="display:flex;justify-content:center;gap:12px;margin-bottom:20px;" id="pin-dots">
              ${Array.from({ length: PIN_LENGTH }, (_, i) => `
                <div class="pin-dot" id="dot-${i}"><div class="pin-dot__fill"></div></div>
              `).join('')}
            </div>

            <!-- Keypad -->
            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;max-width:280px;margin:0 auto 20px;" id="keypad">
              ${[1,2,3,4,5,6,7,8,9,'',0,'⌫'].map(k => k === ''
                ? '<div aria-hidden="true"></div>'
                : `<button class="keypad-btn" data-key="${k}">${k}</button>`
              ).join('')}
            </div>

            <!-- Login Button -->
            <button id="login-btn" class="btn btn-primary btn-full login-submit" style="margin-bottom:10px;">
              Login to POS (PIN)
            </button>

            <!-- Superadmin Manual Override Clock-In Button -->
            <button id="login-admin-override-btn" type="button" class="btn btn-secondary btn-full login-override-btn" style="font-size:13px; font-weight:600; height:42px; display:flex; align-items:center; justify-content:center; gap:8px;">
              <span class="material-symbols-outlined" style="font-size:18px;">vpn_key</span>
              Superadmin Clock-In Override
            </button>
          </div>

          <!-- Timeclock Mode (Hidden by default) -->
          <div id="mode-timeclock" style="width:100%; display:none; text-align:center;">
            <div class="login-timeclock-icon-wrap" style="width:80px;height:80px;margin:10px auto 20px;background:var(--color-surface-container-high);border-radius:50%;display:flex;align-items:center;justify-content:center;border:1px solid var(--color-outline-variant);">
              <span class="material-symbols-outlined login-timeclock-icon" style="font-size:40px;color:var(--color-primary);">fingerprint</span>
            </div>
            <h1 class="login-timeclock-title" style="font-size:var(--text-headline-xl-size);font-weight:700;color:var(--color-primary); margin-bottom:12px;">Clock In / Out</h1>
            <p class="login-timeclock-desc" style="font-size:var(--text-body-md-size);color:var(--color-on-surface-variant);margin-bottom:32px;">Place your finger on the scanner to record your attendance.</p>
            
            <button id="bio-timeclock-btn" class="btn btn-primary btn-full login-timeclock-btn" style="font-size:16px; font-weight:600; height:56px; display:flex; align-items:center; justify-content:center; gap:8px;">
              <span class="material-symbols-outlined" style="font-size: 24px;">fingerprint</span>
              Scan Fingerprint
            </button>

            <button id="admin-override-clockin-btn" class="btn btn-secondary btn-full login-timeclock-override-btn" style="font-size:14px; font-weight:600; height:46px; margin-top:12px; display:flex; align-items:center; justify-content:center; gap:8px;">
              <span class="material-symbols-outlined" style="font-size: 20px;">vpn_key</span>
              Admin Override Clock-In
            </button>
          </div>

        </div>
      </section>
    </div>

  </div>`;
}

/* ── Staff Selection & Events ───────────────────────────────────────────── */

function handleStaffSelect(idx, el) {
  if (idx === undefined || idx === null || isNaN(idx) || !staffRoster[idx]) return;
  selectedStaff = staffRoster[idx];

  const nameEl = el.querySelector('#staff-name');
  const shiftEl = el.querySelector('#staff-shift');
  const avatarEl = el.querySelector('#staff-selector .avatar');

  if (isPinAuthenticated) {
    if (nameEl) nameEl.textContent = selectedStaff.name;
    if (shiftEl) shiftEl.textContent = selectedStaff.shift;
    if (avatarEl) avatarEl.textContent = getInitials(selectedStaff.name);
  } else {
    if (nameEl) nameEl.textContent = 'Staff Member';
    if (shiftEl) shiftEl.textContent = 'Authentication Required';
    if (avatarEl) avatarEl.innerHTML = '<span class="material-symbols-outlined" style="font-size:24px;">lock</span>';
  }

  // Explicitly close the dropdown menu
  const dd = el.querySelector('#staff-dropdown');
  if (dd) dd.style.display = 'none';

  pin = '';
  updatePinDots(el);
}

function showLateModal(staffName, latenessMins) {
  const overlay = document.createElement('div');
  overlay.style.position = 'fixed';
  overlay.style.top = '0'; overlay.style.left = '0'; overlay.style.width = '100vw'; overlay.style.height = '100vh';
  overlay.style.background = 'rgba(0,0,0,0.6)';
  overlay.style.backdropFilter = 'blur(4px)';
  overlay.style.zIndex = '99999';
  overlay.style.display = 'flex';
  overlay.style.alignItems = 'center';
  overlay.style.justifyContent = 'center';

  const modal = document.createElement('div');
  modal.style.background = 'var(--color-surface)';
  modal.style.borderRadius = 'var(--radius-xl)';
  modal.style.padding = '32px';
  modal.style.maxWidth = '400px';
  modal.style.width = '90%';
  modal.style.boxShadow = 'var(--shadow-modal)';
  modal.style.textAlign = 'center';
  
  modal.innerHTML = `
    <span class="material-symbols-outlined" style="font-size:48px; color:var(--color-error); margin-bottom:16px;">schedule</span>
    <h2 style="font-size:20px; font-weight:700; color:var(--color-on-surface); margin-bottom:8px;">Late Clock In</h2>
    <p style="color:var(--color-on-surface-variant); margin-bottom:16px;">
      <b>${staffName}</b>, you are clocking in <b>${latenessMins} minutes late</b>.
    </p>
    <div style="background:rgba(255,183,3,0.15); color:#d99b00; padding:12px; border-radius:var(--radius-md); font-size:13px; margin-bottom:24px;">
      <span class="material-symbols-outlined" style="font-size:16px; vertical-align:middle; margin-right:6px;">campaign</span>
      The Superadmin has been notified of this lateness, and a penalty may be applied.
    </div>
    <button class="btn btn-primary btn-full" id="late-modal-ack" style="font-size:15px;">I Understand</button>
  `;

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  modal.querySelector('#late-modal-ack').addEventListener('click', () => {
    overlay.remove();
  });
}

let isSubmitting = false;

function bindLoginEvents(el) {
  // Dropdown listeners removed because staff selection is now anonymous via PIN
  el.querySelector('#keypad').addEventListener('click', (e) => {
    if (isSubmitting) return;
    const btn = e.target.closest('.keypad-btn');
    if (!btn) return;
    const key = btn.dataset.key;
    if (key === '⌫') {
      pin = pin.slice(0, -1);
    } else if (key !== '' && pin.length < PIN_LENGTH) {
      pin += key;
    }
    clearPinError(el);
    updatePinDots(el);
    if (pin.length === PIN_LENGTH && !isSubmitting) {
      submitPin();
    }
  });

  // Physical Keyboard Entry (strictly one number at a time: 0-9, backspace, enter, escape)
  cleanupLoginKeyHandler();

  const handlePhysicalKey = (e) => {
    // Never capture native browser/OS shortcuts (e.g. Ctrl+0 zoom reset) as PIN input
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // Ignore key repeat bursts from held keys
    if (e.repeat) return;

    if (!document.body.contains(el)) {
      cleanupLoginKeyHandler();
      return;
    }
    const modalOpen = document.querySelector(
      '.modal-overlay[style*="display: flex"], .modal-overlay[style*="display:flex"], .modal-overlay[style*="display: block"], #rms-confirm-popover'
    );
    if (modalOpen && modalOpen.style.display !== 'none') return;
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
      return;
    }

    if (isSubmitting) return;

    if (e.key >= '0' && e.key <= '9') {
      e.preventDefault();
      // Strictly one digit at a time until 4 are complete
      if (pin.length < PIN_LENGTH) {
        pin += e.key;
        clearPinError(el);
        updatePinDots(el);
        if (pin.length === PIN_LENGTH && !isSubmitting) {
          submitPin();
        }
      }
      return;
    }

    if (e.key === 'Backspace') {
      e.preventDefault();
      if (pin.length > 0) {
        pin = pin.slice(0, -1);
        clearPinError(el);
        updatePinDots(el);
      }
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      pin = '';
      clearPinError(el);
      updatePinDots(el);
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      if (!isSubmitting && pin.length === PIN_LENGTH) {
        submitPin();
      }
      return;
    }
  };

  activeLoginKeydownHandler = handlePhysicalKey;
  window.addEventListener('keydown', activeLoginKeydownHandler);

  // Login Button Submit
  el.querySelector('#login-btn').addEventListener('click', () => {
    if (!isSubmitting) submitPin();
  });

  // Tab Switching
  const tabLogin = el.querySelector('#tab-login');
  const tabTimeclock = el.querySelector('#tab-timeclock');
  const loginHeader = el.querySelector('#login-header');
  const loginSelector = el.querySelector('#login-staff-selector');
  const loginPin = el.querySelector('#login-pin-entry');
  const modeTimeclock = el.querySelector('#mode-timeclock');

  // Switch panels immediately without blocking on forced layout reflows
  const replayEnter = (nodes) => {
    nodes.forEach(n => n.classList.add('login-enter'));
  };

  const setAuthTab = (mode) => {
    const isLogin = mode === 'login';
    tabLogin.classList.toggle('auth-tab--active', isLogin);
    tabTimeclock.classList.toggle('auth-tab--active', !isLogin);

    loginHeader.style.display = isLogin ? 'block' : 'none';
    loginSelector.style.display = isLogin ? 'block' : 'none';
    loginPin.style.display = isLogin ? 'block' : 'none';
    modeTimeclock.style.display = isLogin ? 'none' : 'block';

    replayEnter(isLogin ? [loginHeader, loginSelector, loginPin] : [modeTimeclock]);
  };

  tabLogin.addEventListener('click', () => setAuthTab('login'));
  tabTimeclock.addEventListener('click', () => setAuthTab('timeclock'));

  // Fingerprint Clock In/Out (Timeclock)
  const bioBtn = el.querySelector('#bio-timeclock-btn');
  if (bioBtn) {
    bioBtn.addEventListener('click', async () => {
      bioBtn.disabled = true;
      const origText = bioBtn.innerHTML;
      bioBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size: 24px; animation: spin 1s linear infinite;">hourglass_empty</span> Scanning...';
      bioBtn.style.color = 'var(--color-primary)';
      
      showToast('Hardware Scanner Active: Place your finger firmly on the ZKTeco scanner.', 'info');
      
      try {
        const res = await fetch('/api/v1/time/clock-in-biometric', {
          method: 'POST'
        });
        const data = await res.json();

        if (!res.ok) {
          throw new Error(data.error || data.message || 'Biometric scan failed');
        }
        
        if (data.clocked_out) {
          showToast(`Clocked out successfully for ${data.staff?.name || ''}.`, 'success');
        } else {
          showToast(`Clocked in successfully for ${data.staff?.name || ''}. Please switch to the Login tab to access the POS.`, 'success');
          if (data.is_late && data.lateness_mins > 0 && !data.is_resume) {
            showLateModal(data.staff?.name || '', data.lateness_mins);
          }
        }
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        bioBtn.disabled = false;
        bioBtn.innerHTML = origText;
        bioBtn.style.color = '';
      }
    });
  }

  // Admin Override Clock-In Buttons (both Login panel and Timeclock panel)
  const openOverride = () => showAdminOverrideModal(el);
  const loginOverrideBtn = el.querySelector('#login-admin-override-btn');
  if (loginOverrideBtn) {
    loginOverrideBtn.addEventListener('click', openOverride);
  }
  const overrideBtn = el.querySelector('#admin-override-clockin-btn');
  if (overrideBtn) {
    overrideBtn.addEventListener('click', openOverride);
  }
}

async function submitPin() {
  if (isSubmitting) return;
  if (pin.length < PIN_LENGTH) {
    showToast('Please enter a 4-digit PIN', 'error');
    return;
  }

  isSubmitting = true;
  const loginBtn = document.getElementById('login-btn');
  const origBtnText = loginBtn ? loginBtn.innerHTML : '';
  if (loginBtn) {
    loginBtn.disabled = true;
    loginBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px; animation: spin 1s linear infinite; vertical-align:middle; margin-right:6px;">sync</span> Authenticating...';
  }

  try {
    // Authenticate against the backend.
    // Anonymous PIN login: if the user hasn't explicitly authenticated/selected someone,
    // we pass empty loginName so backend matches by PIN across active staff.
    const loginName = isPinAuthenticated ? (selectedStaff?.name || '') : '';
    const { role, shiftWindow } = await login(loginName, pin);

    // ── Backend auth succeeded ──
    isPinAuthenticated = true;
    
    if (shiftWindow && shiftWindow.is_late && shiftWindow.lateness_mins > 0) {
      showLateModal(selectedStaff?.name || loginName || 'Staff Member', shiftWindow.lateness_mins);
    }
    
    // Save to global app state and navigate
    cleanupLoginKeyHandler();
    showToast('Login successful', 'success');
    bindAuthenticatedIdentity();

    // Enter the app immediately on login success (no artificial delay)
    flashPinSuccess(document);

    const currentWorkspace = (getCurrentUser()?.workspace_id || '').toLowerCase() || safeGetStorage('rms_workspace') || 'restaurant';
    window.dispatchEvent(new CustomEvent('app:login', { detail: { role, workspace: currentWorkspace } }));
    
    // Enter the app instantly; screens subscribe to stores (which start from
    // their cached state) and re-render as the background hydration lands.
    navigate(defaultScreenForRole(role));
    bootstrapApp().catch(e => console.warn('Background hydration failed', e));

  } catch (err) {
    pin = '';
    const el = document.getElementById('screen-login') || document.querySelector('.login-layout') || document;
    if (el) updatePinDots(el);
    if (el) flashPinError(el);
    // Handle specific errors cleanly
    let errMsg = err.message || 'Login failed';
    if (errMsg.includes('ACCOUNT_INACTIVE') || errMsg.toLowerCase().includes('inactive')) {
      errMsg = 'Access Denied: Your account is inactive. Please contact the administrator.';
    } else if (errMsg.includes('403') || errMsg.includes('NOT_CLOCKED_IN') || errMsg.includes('clock in via the Timeclock')) {
      errMsg = 'You must clock in via the Timeclock before logging into the POS.';
    } else if (errMsg.includes('401') || errMsg.toLowerCase().includes('invalid')) {
      errMsg = 'Invalid PIN.';
    }
    
    showToast(errMsg, 'error');
  } finally {
    isSubmitting = false;
    if (loginBtn) {
      loginBtn.disabled = false;
      loginBtn.innerHTML = origBtnText || 'Login to POS (PIN)';
    }
    const el = document.getElementById('screen-login') || document.querySelector('.login-layout') || document;
    if (el && pin.length < PIN_LENGTH) updatePinDots(el);
  }
}

function updatePinDots(el) {
  const container = el || document.getElementById('screen-login') || document.querySelector('.login-layout') || document;
  for (let i = 0; i < PIN_LENGTH; i++) {
    const dot = container.querySelector(`#dot-${i}`);
    if (!dot) continue;
    const filled = i < pin.length;
    dot.classList.toggle('pin-dot--filled', filled);
    dot.classList.toggle('pin-dot--active', i === pin.length);
  }
}

/** Clear the rejected-PIN shake state once the user starts typing again. */
function clearPinError(el) {
  const wrap = (el || document).querySelector('#pin-dots');
  if (wrap) wrap.classList.remove('pin-dots--error');
}

/** Shake + redden the PIN dots when a PIN is rejected. */
function flashPinError(el) {
  const wrap = (el || document).querySelector('#pin-dots');
  if (!wrap) return;
  wrap.classList.remove('pin-dots--error');
  void wrap.offsetWidth; // restart the animation on repeated failures
  wrap.classList.add('pin-dots--error');
  setTimeout(() => wrap.classList.remove('pin-dots--error'), 900);
}

/** Green flash across the PIN dots just before the app opens. */
function flashPinSuccess(el) {
  const wrap = (el || document).querySelector('#pin-dots');
  if (!wrap) return;
  wrap.classList.add('pin-dots--success');
}

export function getPin() {
  return pin;
}

async function showAdminOverrideModal(el) {
  const overlay = document.createElement('div');
  overlay.className = 'modal-backdrop';
  overlay.style.position = 'fixed';
  overlay.style.inset = '0';
  overlay.style.background = 'rgba(0,0,0,0.7)';
  overlay.style.backdropFilter = 'blur(4px)';
  overlay.style.zIndex = '9999999';
  overlay.style.display = 'flex';
  overlay.style.alignItems = 'center';
  overlay.style.justifyContent = 'center';
  overlay.style.padding = '16px';

  const modal = document.createElement('div');
  modal.className = 'modal-card';
  modal.style.background = 'var(--color-surface)';
  modal.style.border = '1px solid var(--color-surface-container-high)';
  modal.style.borderRadius = 'var(--radius-xl)';
  modal.style.padding = '24px';
  modal.style.maxWidth = '420px';
  modal.style.width = '100%';
  modal.style.boxShadow = 'var(--shadow-modal)';

  // Build candidate list immediately from cached roster; refresh asynchronously below
  function normalizeWs(w) {
    const s = String(w || '').toUpperCase().trim();
    if (s.includes('BAR') || s.includes('GRILL')) return 'BAR_GRILL';
    if (s.includes('REST')) return 'RESTAURANT';
    if (!s || s === 'GLOBAL' || s === 'ALL') return 'GLOBAL';
    return s;
  }

  function resolveCandidates() {
    const currentRoster = buildStaffRoster();
    let list = currentRoster.filter(s => String(s.role || '').toUpperCase() !== 'SUPERADMIN');
    if (list.length === 0) {
      list = [
        { name: 'Jenny Wilson',    role: 'WAITER',         id: 'emp_001', workspace: 'BAR_GRILL' },
        { name: 'Marco Esposito',  role: 'CHEF_BARTENDER', id: 'emp_002', workspace: 'BAR_GRILL' },
        { name: 'David Adebayo',   role: 'WAITER',         id: 'emp_005', workspace: 'RESTAURANT' },
        { name: 'Amara Chioma',    role: 'CHEF_BARTENDER', id: 'emp_006', workspace: 'RESTAURANT' },
        { name: 'Sam Okafor',      role: 'MANAGER',        id: 'emp_003', workspace: 'GLOBAL' },
      ];
    }
    return list;
  }

  let allCandidates = resolveCandidates();

  function renderOptions(wsFilter = 'ALL') {
    const list = allCandidates.filter(s => {
      if (wsFilter === 'ALL') return true;
      const sws = normalizeWs(s.workspace);
      if (sws === 'GLOBAL') return true;
      return sws === wsFilter;
    });

    if (list.length === 0) {
      return '<option value="" disabled selected>No staff in this workspace</option>';
    }

    return list.map(s => {
      const sws = normalizeWs(s.workspace);
      const wsTag = sws === 'BAR_GRILL' ? '🍸 Bar & Grill' :
                    sws === 'RESTAURANT' ? '🍽️ Restaurant' :
                    '🌐 Both / Global';
      return `<option value="${s.id}">${s.name} (${s.role}) — ${wsTag}</option>`;
    }).join('');
  }

  modal.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:14px;">
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="material-symbols-outlined" style="color:var(--color-primary); font-size:24px;">vpn_key</span>
        <h3 style="font-size:17px; font-weight:700; color:var(--color-on-surface); margin:0;">Superadmin Override</h3>
      </div>
      <button class="modal-close-btn btn-icon" style="background:transparent; border:none; color:var(--color-on-surface-variant); cursor:pointer;">
        <span class="material-symbols-outlined">close</span>
      </button>
    </div>

    <p style="font-size:12px; color:var(--color-on-surface-variant); margin-bottom:14px; line-height:1.4;">
      Manual clock-in for both <b>Restaurant</b> and <b>Bar &amp; Grill</b> staff when fingerprint hardware is offline.
    </p>

    <!-- Workspace Tabs Filter -->
    <div style="margin-bottom:12px;">
      <label style="display:block; font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--color-on-surface-variant); margin-bottom:6px;">Workspace Filter</label>
      <div style="display:flex; gap:6px; background:var(--color-surface-container-high); padding:3px; border-radius:8px;">
        <button type="button" class="override-ws-tab-btn" data-ws="ALL" style="flex:1; border:none; border-radius:6px; padding:6px 4px; font-size:11px; font-weight:700; cursor:pointer; background:var(--color-primary); color:var(--color-on-primary); transition:all 0.15s;">
          All Staff
        </button>
        <button type="button" class="override-ws-tab-btn" data-ws="RESTAURANT" style="flex:1; border:none; border-radius:6px; padding:6px 4px; font-size:11px; font-weight:700; cursor:pointer; background:transparent; color:var(--color-on-surface-variant); transition:all 0.15s;">
          🍽️ Restaurant
        </button>
        <button type="button" class="override-ws-tab-btn" data-ws="BAR_GRILL" style="flex:1; border:none; border-radius:6px; padding:6px 4px; font-size:11px; font-weight:700; cursor:pointer; background:transparent; color:var(--color-on-surface-variant); transition:all 0.15s;">
          🍸 Bar &amp; Grill
        </button>
      </div>
    </div>

    <div style="margin-bottom:14px;">
      <label style="display:block; font-size:11px; font-weight:600; text-transform:uppercase; color:var(--color-on-surface-variant); margin-bottom:6px;">Staff Member</label>
      <select id="override-staff-select" class="form-input" style="width:100%; height:44px; border-radius:8px; padding:0 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); border:1px solid var(--color-surface-variant); font-size:13px;">
        ${renderOptions('ALL')}
      </select>
    </div>

    <div style="margin-bottom:18px;">
      <label style="display:block; font-size:11px; font-weight:600; text-transform:uppercase; color:var(--color-on-surface-variant); margin-bottom:6px;">Superadmin 4-Digit PIN</label>
      <input type="password" id="override-admin-pin" maxlength="4" placeholder="••••" autocomplete="off" style="width:100%; height:46px; border-radius:8px; padding:0 12px; background:var(--color-surface-container-high); color:var(--color-on-surface); border:1px solid var(--color-surface-variant); font-size:20px; font-family:var(--font-mono); text-align:center; letter-spacing:8px;">
    </div>

    <div style="display:flex; gap:10px;">
      <button id="override-cancel-btn" class="btn btn-secondary" style="flex:1; height:42px;">Cancel</button>
      <button id="override-submit-btn" class="btn btn-primary" style="flex:1; height:42px; background:#FFB703; color:#412d00; font-weight:700;">Clock In</button>
    </div>
  `;

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const selectEl = modal.querySelector('#override-staff-select');
  let activeOverrideWs = 'ALL';
  if (typeof staffStore.syncPublicRoster === 'function') {
    staffStore.syncPublicRoster().then(updated => {
      if (!updated || !overlay.isConnected || !selectEl) return;
      const prevVal = selectEl.value;
      allCandidates = resolveCandidates();
      selectEl.innerHTML = renderOptions(activeOverrideWs);
      if (prevVal && Array.from(selectEl.options).some(o => o.value === prevVal)) {
        selectEl.value = prevVal;
      }
    }).catch(() => {});
  }
  modal.querySelectorAll('.override-ws-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetWs = btn.dataset.ws;
      activeOverrideWs = targetWs;
      modal.querySelectorAll('.override-ws-tab-btn').forEach(b => {
        const isActive = b.dataset.ws === targetWs;
        b.style.background = isActive ? 'var(--color-primary)' : 'transparent';
        b.style.color = isActive ? 'var(--color-on-primary)' : 'var(--color-on-surface-variant)';
      });
      selectEl.innerHTML = renderOptions(targetWs);
    });
  });

  const close = () => overlay.remove();
  modal.querySelector('.modal-close-btn').addEventListener('click', close);
  modal.querySelector('#override-cancel-btn').addEventListener('click', close);

  const pinInput = modal.querySelector('#override-admin-pin');
  pinInput.focus();

  const submitBtn = modal.querySelector('#override-submit-btn');
  submitBtn.addEventListener('click', async () => {
    const staffId = modal.querySelector('#override-staff-select').value;
    const adminPin = pinInput.value.trim();

    if (!staffId) {
      showToast('Select a staff member', 'error');
      return;
    }
    if (adminPin.length !== 4) {
      showToast('Enter 4-digit Superadmin PIN', 'error');
      pinInput.focus();
      return;
    }

    submitBtn.disabled = true;
    submitBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px; animation:spin 1s linear infinite;">hourglass_empty</span>';

    try {
      const data = await staffStore.overrideClockIn(staffId, 'Superadmin Manual Override', adminPin);
      close();
      showToast(data.message || 'Clocked in successfully via override', 'success');

      // Select this staff and flip back to Login tab for immediate POS entry
      const idx = staffRoster.findIndex(s => s.id === staffId);
      if (idx !== -1) {
        handleStaffSelect(idx, el);
      }
      const tabLogin = el.querySelector('#tab-login');
      if (tabLogin) tabLogin.click();
    } catch (err) {
      showToast(err.message || 'Override failed', 'error');
      submitBtn.disabled = false;
      submitBtn.innerHTML = 'Clock In';
      pinInput.value = '';
      pinInput.focus();
    }
  });
}

