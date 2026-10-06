/**
 * screens/login.js — Employee PIN Login Screen
 * Design source: employee_pin_login/code.html (Midnight Service Design DNA)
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
          id: e.id
        };
      });
    }
  } catch (err) {
    console.warn('Failed to load staff from store:', err);
  }
  // Fallback seed data if store is empty or unavailable
  return [
    { name: 'Jenny Wilson',    shift: '08:00 – 16:00', pin: '1234', role: 'WAITER',         id: 'emp_001' },
    { name: 'Marco Esposito',  shift: '16:00 – 00:00', pin: '5678', role: 'CHEF_BARTENDER', id: 'emp_002' },
    { name: 'Sam Okafor',      shift: '09:00 – 17:00', pin: '9999', role: 'MANAGER',        id: 'emp_003' },
    { name: 'Superadmin Root', shift: 'Full Access',    pin: '0000', role: 'SUPERADMIN',     id: 'emp_004' },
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

export function mountLogin(el) {
  pin = '';
  isPinAuthenticated = false;
  staffRoster = buildStaffRoster();
  if (!staffRoster.find(s => s.id === selectedStaff?.id)) {
    selectedStaff = staffRoster[0];
  }
  el.innerHTML = renderLogin();
  bindLoginEvents(el);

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
  selectedStaff = found || staffRoster[0] || { name: 'Superadmin Root', shift: 'Full Access', pin: '0000', role: 'SUPERADMIN', id: 'emp_004' };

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
  <div style="display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px;background:var(--color-background);">
    <div class="login-layout">

      <!-- Left: Hero Panel -->
      <section class="login-layout__hero">
        <div style="position:absolute;inset:0;z-index:0;">
          <div style="position:absolute;inset:0;background:linear-gradient(135deg,#0e0e0e 0%,#1c1b1b 50%,#201f1f 100%);"></div>
          <div style="position:absolute;inset:0;background:linear-gradient(to top,var(--color-background) 0%,rgba(19,19,19,0.4) 60%,transparent 100%);"></div>
        </div>
        <div style="position:relative;z-index:1;max-width:400px;">
          <div style="display:flex;align-items:center;gap:12px;color:var(--color-primary);margin-bottom:20px;">
            <img src="/img/rms-logo.svg" alt="RMS Logo" style="width:44px;height:44px;border-radius:10px;display:block;flex-shrink:0;">
            <span style="font-size:28px;font-weight:700;letter-spacing:-0.02em;">RMS</span>
          </div>
          <blockquote style="font-size:var(--text-headline-sm-size);color:var(--color-on-surface-variant);font-style:italic;line-height:1.6;">
            "Serve customers the best food with prompt and friendly service in a welcoming atmosphere."
          </blockquote>
          <p style="font-size:var(--text-body-sm-size);color:var(--color-on-surface-variant);margin-top:16px;">— Restaurant Management System</p>
        </div>
      </section>

      <!-- Right: Auth Panel -->
      <section class="login-layout__panel">
        <div style="width:100%;max-width:380px;display:flex;flex-direction:column;align-items:center;gap:24px;">

          <!-- Header -->
          <div style="text-align:center;">
            <div style="width:64px;height:64px;margin:0 auto 12px;background:var(--color-surface-container-high);border-radius:50%;display:flex;align-items:center;justify-content:center;border:1px solid var(--color-outline-variant);">
              <span class="material-symbols-outlined" style="font-size:32px;color:var(--color-primary);">lock</span>
            </div>
            <h1 style="font-size:var(--text-headline-xl-size);font-weight:700;color:var(--color-primary);">Staff Sign In & Clock-In</h1>
            <p style="font-size:var(--text-body-sm-size);color:var(--color-on-surface-variant);margin-top:4px;">Enter your 4-digit PIN to begin your shift.</p>
          </div>

          <!-- Staff Selector -->
          <div style="position:relative;width:100%;">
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

          <!-- PIN Entry -->
          <div style="width:100%;">
            <!-- PIN Dots -->
            <div style="display:flex;justify-content:center;gap:12px;margin-bottom:20px;" id="pin-dots">
              ${Array.from({ length: PIN_LENGTH }, (_, i) => `
                <div class="pin-dot" id="dot-${i}"><div class="pin-dot__fill"></div></div>
              `).join('')}
            </div>

            <!-- Keypad -->
            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;max-width:280px;margin:0 auto 20px;" id="keypad">
              ${[1,2,3,4,5,6,7,8,9,'',0,'⌫'].map(k => `
                <button class="keypad-btn" data-key="${k}">${k}</button>
              `).join('')}
            </div>

            <!-- Start Shift Button -->
            <button id="start-shift-btn" class="btn btn-primary btn-full" style="font-size:15px; font-weight:600; background: #FFB703; color: #412d00; height:46px; margin-bottom: 12px;">
              Start Shift (PIN)
            </button>
            
            <div style="display: flex; gap: 8px;">
              <!-- Fingerprint Clock In Button -->
              <button id="bio-clock-in-btn" class="btn btn-secondary btn-full" style="font-size:15px; font-weight:600; height:46px; display:flex; align-items:center; justify-content:center; gap:8px; flex: 1;">
                <span class="material-symbols-outlined" style="font-size: 20px;">fingerprint</span>
                Clock In
              </button>

              <!-- Biometric Login Button -->
              <button id="bio-login-btn" class="btn btn-secondary btn-full" style="font-size:15px; font-weight:600; height:46px; display:flex; align-items:center; justify-content:center; gap:8px; flex: 1; background: var(--color-surface-container-high); border-color: var(--color-primary); color: var(--color-primary);">
                <span class="material-symbols-outlined" style="font-size: 20px;">login</span>
                Biometric Login
              </button>
            </div>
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

function bindLoginEvents(el) {
  // Dropdown listeners removed because staff selection is now anonymous via PIN
  el.querySelector('#keypad').addEventListener('click', (e) => {
    const btn = e.target.closest('.keypad-btn');
    if (!btn) return;
    const key = btn.dataset.key;
    if (key === '⌫') {
      pin = pin.slice(0, -1);
    } else if (key !== '' && pin.length < PIN_LENGTH) {
      pin += key;
    }
    updatePinDots(el);
    if (pin.length === PIN_LENGTH) {
      submitPin();
    }
  });

  // Start Shift PIN Submit
  el.querySelector('#start-shift-btn').addEventListener('click', submitPin);

  // Fingerprint Clock In
  const bioBtn = el.querySelector('#bio-clock-in-btn');
  if (bioBtn) {
    bioBtn.addEventListener('click', async () => {
      bioBtn.disabled = true;
      const origText = bioBtn.innerHTML;
      bioBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size: 20px; animation: spin 1s linear infinite;">hourglass_empty</span> Scanning... Place finger now';
      bioBtn.style.color = 'var(--color-primary)';
      
      showToast('Hardware Scanner Active: Place your finger firmly on the ZKTeco scanner.', 'info', 5000);
      
      try {
        const res = await fetch('/api/v1/time/clock-in-biometric', {
          method: 'POST'
        });
        const data = await res.json();
        
        if (res.status === 409) {
          showToast('You are already clocked in.', 'warning', 4000);
          return;
        }

        if (!res.ok) {
          throw new Error(data.error || data.message || 'Biometric clock-in failed');
        }
        
        showToast(`${data.message || 'Clocked in successfully.'} Please enter your PIN to login.`, 'success', 6000);
        
        // Auto-select the identified staff if found in roster
        if (data.staff && data.staff.name) {
          const idx = staffRoster.findIndex(s => s.name === data.staff.name);
          if (idx !== -1) {
            handleStaffSelect(idx, el);
          }
        }
      } catch (err) {
        showToast(err.message, 'error', 6000);
      } finally {
        bioBtn.disabled = false;
        bioBtn.innerHTML = origText;
        bioBtn.style.color = '';
      }
    });
  }

  // Biometric Login
  const bioLoginBtn = el.querySelector('#bio-login-btn');
  if (bioLoginBtn) {
    bioLoginBtn.addEventListener('click', async () => {
      bioLoginBtn.disabled = true;
      const origText = bioLoginBtn.innerHTML;
      bioLoginBtn.innerHTML = '<span class="material-symbols-outlined" style="font-size: 20px; animation: spin 1s linear infinite;">hourglass_empty</span> Scanning... Place finger now';
      
      showToast('Hardware Scanner Active: Place your finger firmly on the ZKTeco scanner.', 'info', 5000);
      
      try {
        const auth = await import('../auth.js');
        const { token, role } = await auth.loginBiometric();
        
        showToast('Login successful', 'success');
        bindAuthenticatedIdentity();
        
        // Ensure workspace is correctly set from backend role logic, or default to restaurant
        const currentWorkspace = safeGetStorage('rms_workspace') || 'restaurant';
        window.dispatchEvent(new CustomEvent('app:login', { detail: { token, role, workspace: currentWorkspace } }));
        
        // Hydrate stores and navigate
        await bootstrapApp();
        navigate(defaultScreenForRole(role));
      } catch (err) {
        showToast(err.message, 'error', 6000);
      } finally {
        bioLoginBtn.disabled = false;
        bioLoginBtn.innerHTML = origText;
      }
    });
  }
}

async function submitPin() {
  if (pin.length < PIN_LENGTH) {
    showToast('Please enter a 4-digit PIN', 'error');
    return;
  }

  // Validate clock-in strictly against schedule
  const clockValidation = staffStore.validateClockIn(pin, new Date());
  if (!clockValidation.allowed) {
    showToast(clockValidation.reason || 'Login denied: You are not scheduled for a shift at this time.', 'error');
    pin = '';
    const el = document.getElementById('screen-login');
    if (el) updatePinDots(el);
    return;
  }

  // PIN not found in local store — skip local validation and let the backend
  // authenticate. The backend is the source of truth for credentials.
  if (clockValidation.requiresBackendAuth) {
    try {
      const { role } = await login(selectedStaff?.name || '', pin);
      isPinAuthenticated = true;
      // Identity comes from the authenticated token, not the pre-selected roster entry.
      const who = bindAuthenticatedIdentity();
      showToast(who ? `Welcome back, ${who.name}!` : `Welcome back!`, 'success');
      await bootstrapApp();
      setTimeout(() => {
        navigate(defaultScreenForRole(role));
      }, 600);
    } catch (err) {
      showToast(err.message || 'Invalid PIN', 'error');
      isPinAuthenticated = false;
      pin = '';
      const el = document.getElementById('screen-login');
      if (el) updatePinDots(el);
    }
    return;
  }

  if (clockValidation.isLate) {
    const emp    = clockValidation.employee;
    const shift  = clockValidation.shift;
    const mins   = clockValidation.shift?.latenessMins || 0;
    const actual = new Date().toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: false });

    // ── Extended toast for the staff member ────────────────────────────
    showToast(
      `⚠️ Late Clock-In: You are ${mins} min late for ${shift?.shiftLabel || 'your shift'} (${shift?.startTime}–${shift?.endTime}). This has been logged.`,
      'warning',
      8000   // 8 seconds so staff actually reads it
    );

    // ── Set sessionStorage flag so main.js shows the late modal ────────
    // Stores all details needed for the modal; cleared on browser close so
    // it reappears on the next session (next login).
    try {
      sessionStorage.setItem('rms_late_clockin', JSON.stringify({
        employeeId:   emp?.id,
        employeeName: emp?.name,
        shiftLabel:   shift?.shiftLabel || '',
        scheduledStart: shift?.startTime || '',
        scheduledEnd:   shift?.endTime   || '',
        actualTime:   actual,
        latenessMins: mins,
        timestamp:    new Date().toISOString(),
      }));
    } catch (_) {}

    // ── Persist SA notification to localStorage ─────────────────────────
    // Survives SA logout/login cycles so they see it in the bell panel.
    const notifId = `late_${emp?.id}_${Date.now()}`;
    notificationStore.addLocalNotification({
      id:        notifId,
      type:      'LATE_CLOCK_IN',
      title:     '⏰ Late Clock-In Alert',
      body:      `${emp?.name || 'A staff member'} clocked in ${mins} min late for ${shift?.shiftLabel || 'their shift'} (${shift?.startTime}–${shift?.endTime}). Actual time: ${actual}.`,
      timestamp: new Date().toISOString(),
      icon:      'schedule',
      employeeId: emp?.id,
    });
  }

  // Use the validated employee info from the store (for clock-in metadata only —
  // do NOT reveal the name on the UI until backend authentication succeeds).
  const validatedEmployee = clockValidation.employee || null;

  try {
    // Authenticate against the backend — this is the ONLY gate that reveals identity.
    const loginName = validatedEmployee ? validatedEmployee.name : (selectedStaff?.name || '');
    const { role } = await login(loginName, pin);

    // ── Backend auth succeeded: NOW it's safe to reveal the staff identity ──
    isPinAuthenticated = true;

    if (validatedEmployee) {
      selectedStaff = {
        name: validatedEmployee.name,
        shift: clockValidation.shift
          ? `${clockValidation.shift.startTime} – ${clockValidation.shift.endTime}`
          : selectedStaff.shift,
        pin: validatedEmployee.pin,
        role: validatedEmployee.role,
        id: validatedEmployee.id,
      };

      // Clock in only after successful backend auth
      staffStore.clockIn(selectedStaff.id, 'PIN', clockValidation.shift);
    }

    // Set the active server / header identity from the authenticated token
    // (authoritative) rather than the locally matched roster record.
    bindAuthenticatedIdentity();

    // Reveal authenticated user profile in the UI
    const el = document.getElementById('screen-login');
    if (el) {
      const nameEl = el.querySelector('#staff-name');
      const shiftEl = el.querySelector('#staff-shift');
      const avatarEl = el.querySelector('#staff-selector .avatar');
      if (nameEl) nameEl.textContent = selectedStaff.name;
      if (shiftEl) shiftEl.textContent = selectedStaff.shift;
      if (avatarEl) {
        avatarEl.textContent = getInitials(selectedStaff.name);
        avatarEl.style.background = '';
        avatarEl.style.color = '';
        avatarEl.classList.add('avatar--initials');
      }
    }

    showToast(`Clocked in! Welcome, ${selectedStaff.name}!`, 'success');

    // Hydrate all stores across devices
    await bootstrapApp();

    // Delay navigation so the user can see their revealed profile block
    setTimeout(() => {
      navigate(defaultScreenForRole(role));
    }, 1200);
  } catch (err) {
    showToast(err.message || 'Invalid PIN', 'error');
    isPinAuthenticated = false;
    pin = '';
    const el = document.getElementById('screen-login');
    if (el) updatePinDots(el);
  }
}

function updatePinDots(el) {
  for (let i = 0; i < PIN_LENGTH; i++) {
    const dot = el.querySelector(`#dot-${i} .pin-dot__fill`);
    if (dot) {
      const filled = i < pin.length;
      dot.style.background = filled ? 'var(--color-on-surface)' : 'var(--color-surface-variant)';
    }
  }
}

export function getPin() {
  return pin;
}

