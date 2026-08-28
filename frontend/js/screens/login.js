/**
 * screens/login.js — Employee PIN & Biometric Fingerprint Login Screen
 * Design source: employee_pin_login/code.html (Midnight Service Design DNA)
 *
 * Flow:
 *   1. User selector (dropdown list of staff with shift status & biometric badge)
 *   2. 1-Touch Fingerprint Clock-In button (WebAuthn / Biometric Sensor)
 *   3. 4-digit PIN fallback entry with on-screen keypad
 *   4. "Start Shift" → validates shift window → clocks in employee → sets active server → navigates to role home
 */

import { login, defaultScreenForRole } from '../auth.js';
import { navigate }                     from '../router.js';
import { showToast }                    from '../main.js';
import { staffStore }                   from '../staffStore.js';
import { biometricStore }               from '../biometricStore.js';
import { posStore }                     from '../posStore.js';
import { getInitials }                 from '../utils/helpers.js';

let pin = '';
const PIN_LENGTH = 4;

/**
 * Build staff roster from staffStore, with biometric enrollment status.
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
        const hasBiometric = biometricStore.isEnrolled(e.id);
        return { 
          name: e.name, 
          shift: shiftStr, 
          pin: e.pin, 
          role: e.role, 
          id: e.id, 
          hasBiometric 
        };
      });
    }
  } catch (err) {
    console.warn('Failed to load staff from store:', err);
  }
  // Fallback seed data if store is empty or unavailable
  return [
    { name: 'Jenny Wilson',    shift: '08:00 – 16:00', pin: '1234', role: 'WAITER',         id: 'emp_001', hasBiometric: true },
    { name: 'Marco Esposito',  shift: '16:00 – 00:00', pin: '5678', role: 'CHEF_BARTENDER', id: 'emp_002', hasBiometric: true },
    { name: 'Sam Okafor',      shift: '09:00 – 17:00', pin: '9999', role: 'MANAGER',        id: 'emp_003', hasBiometric: false },
    { name: 'Superadmin Root', shift: 'Full Access',    pin: '0000', role: 'SUPERADMIN',     id: 'emp_004', hasBiometric: true },
  ];
}

let staffRoster = buildStaffRoster();
let selectedStaff = staffRoster[0];

export function mountLogin(el) {
  pin = '';
  staffRoster = buildStaffRoster();
  if (!staffRoster.find(s => s.id === selectedStaff?.id)) {
    selectedStaff = staffRoster[0];
  }
  el.innerHTML = renderLogin();
  bindLoginEvents(el);
}

/* ── Render ─────────────────────────────────────────────────────────────── */

function renderLogin() {
  const isBioEnrolled = biometricStore.isEnrolled(selectedStaff.id);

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
            <span class="material-symbols-outlined" style="font-size:40px;">restaurant_menu</span>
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
              <span class="material-symbols-outlined" style="font-size:32px;color:var(--color-primary);">fingerprint</span>
            </div>
            <h1 style="font-size:var(--text-headline-xl-size);font-weight:700;color:var(--color-primary);">Staff Sign In & Clock-In</h1>
            <p style="font-size:var(--text-body-sm-size);color:var(--color-on-surface-variant);margin-top:4px;">Touch fingerprint or enter PIN to begin your shift.</p>
          </div>

          <!-- Staff Selector -->
          <div style="position:relative;width:100%;">
            <button id="staff-selector" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:14px 16px;background:var(--color-surface-container-high);border-radius:var(--radius-xl);border:1px solid var(--color-surface-variant);cursor:pointer;transition:background var(--duration-base);" aria-haspopup="listbox">
              <div style="display:flex;align-items:center;gap:14px;">
                <div class="avatar avatar--md avatar--initials">${getInitials(selectedStaff.name)}</div>
                <div style="text-align:left;">
                  <div style="display:flex;align-items:center;gap:8px;">
                    <span style="font-weight:600;color:var(--color-on-surface);" id="staff-name">${selectedStaff.name}</span>
                    <span id="staff-bio-badge" class="chip" style="font-size:9px; padding:1px 6px; ${isBioEnrolled ? 'background:rgba(75,220,161,0.15); color:var(--color-tertiary);' : 'background:rgba(255,255,255,0.05); color:var(--color-on-surface-variant);'}">
                      <span class="material-symbols-outlined" style="font-size:12px;">${isBioEnrolled ? 'fingerprint' : 'lock'}</span>
                      ${isBioEnrolled ? 'Biometric' : 'PIN'}
                    </span>
                  </div>
                  <div class="text-label-md" style="color:var(--color-on-surface-variant);" id="staff-shift">${selectedStaff.shift}</div>
                </div>
              </div>
              <span class="material-symbols-outlined" style="color:var(--color-on-surface-variant);">expand_more</span>
            </button>

            <!-- Dropdown -->
            <div id="staff-dropdown" style="display:none;position:absolute;top:calc(100% + 8px);left:0;right:0;background:var(--color-surface-container-high);border:1px solid var(--color-surface-bright);border-radius:var(--radius-xl);z-index:50;overflow:hidden;box-shadow:var(--shadow-modal);">
              ${staffRoster.map((s, i) => `
                <button data-idx="${i}" class="staff-option" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:12px 16px;background:transparent;border:none;cursor:pointer;transition:background var(--duration-fast);text-align:left;">
                  <div style="display:flex;align-items:center;gap:12px;">
                    <div class="avatar avatar--sm avatar--initials">${getInitials(s.name)}</div>
                    <div>
                      <div style="font-size:var(--text-body-sm-size);font-weight:600;color:var(--color-on-surface);">${s.name}</div>
                      <div class="text-label-md" style="color:var(--color-on-surface-variant);">${s.role}</div>
                    </div>
                  </div>
                  ${s.hasBiometric ? `
                    <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-tertiary);" title="Fingerprint Enrolled">fingerprint</span>
                  ` : ''}
                </button>
              `).join('')}
            </div>
          </div>

          <!-- Quick Biometric Fingerprint Button -->
          <div style="width:100%;">
            <button id="btn-biometric-clockin" class="btn btn-full" style="height:48px; background:linear-gradient(135deg, rgba(255,183,3,0.18) 0%, rgba(255,183,3,0.08) 100%); border:1px solid var(--color-primary); color:var(--color-primary); font-weight:600; font-size:14px; border-radius:var(--radius-lg); display:flex; align-items:center; justify-content:center; gap:10px; box-shadow:0 4px 14px rgba(255,183,3,0.15); transition:all var(--duration-fast);">
              <span class="material-symbols-outlined" style="font-size:22px;">fingerprint</span>
              <span>1-Touch Biometric Sign In</span>
            </button>
          </div>

          <div style="display:flex; align-items:center; gap:12px; width:100%;">
            <div style="flex:1; height:1px; background:var(--color-surface-container-highest);"></div>
            <span class="text-label-md" style="color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase; letter-spacing:0.08em;">Or Enter 4-Digit PIN</span>
            <div style="flex:1; height:1px; background:var(--color-surface-container-highest);"></div>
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
            <button id="start-shift-btn" class="btn btn-primary btn-full" style="font-size:15px; font-weight:600; background: #FFB703; color: #412d00; height:46px;">
              Start Shift (PIN)
            </button>
          </div>

        </div>
      </section>
    </div>

    <!-- Biometric Touch Sensor Scanner Modal -->
    <div id="biometric-login-modal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.85); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px); z-index:9999; align-items:center; justify-content:center; padding:16px;">
      <div class="card" style="background:var(--color-surface); border:1px solid var(--color-surface-container-highest); border-radius:24px; padding:36px 28px; max-width:380px; width:100%; text-align:center; box-shadow:0 24px 60px rgba(0,0,0,0.6); position:relative;">
        
        <button id="btn-close-bio-modal" class="btn-icon" style="position:absolute; top:16px; right:16px; background:rgba(255,255,255,0.05); color:var(--color-on-surface-variant); border-radius:50%;">
          <span class="material-symbols-outlined" style="font-size:20px;">close</span>
        </button>

        <div style="margin-bottom:20px;">
          <h3 class="text-headline-sm text-on-surface" style="font-size:20px; font-weight:700;">Fingerprint Biometric Scanner</h3>
          <p class="text-body-sm text-on-surface-variant mt-1" id="bio-modal-subtitle">
            Authenticating for <strong class="text-primary">${selectedStaff.name}</strong>
          </p>
        </div>

        <!-- Interactive Sensor Pad -->
        <div id="bio-sensor-pad" class="fingerprint-sensor-pad" style="width:140px; height:140px; margin:0 auto 24px; border-radius:50%; background:radial-gradient(circle, rgba(255,183,3,0.15) 0%, rgba(19,19,19,0.9) 70%); border:2px dashed var(--color-primary); display:flex; align-items:center; justify-content:center; cursor:pointer; position:relative; overflow:hidden; box-shadow:0 0 30px rgba(255,183,3,0.2);">
          <div class="fingerprint-laser-line"></div>
          <span class="material-symbols-outlined fingerprint-icon" style="font-size:64px; color:var(--color-primary);">fingerprint</span>
        </div>

        <div id="bio-scan-status" style="font-size:13px; font-weight:600; color:var(--color-primary); min-height:24px; margin-bottom:16px;">
          Touch the sensor to clock in
        </div>

        <p class="text-label-md text-on-surface-variant" style="font-size:11px; line-height:1.4;">
          Compatible with Touch ID, Windows Hello, optical USB readers, or screen touch.
        </p>
      </div>
    </div>

  </div>`;
}

/* ── Events ─────────────────────────────────────────────────────────────── */

function bindLoginEvents(el) {
  // Staff selector toggle
  el.querySelector('#staff-selector').addEventListener('click', () => {
    const dd = el.querySelector('#staff-dropdown');
    dd.style.display = dd.style.display === 'none' ? 'block' : 'none';
  });

  // Staff option pick
  el.querySelectorAll('.staff-option').forEach(btn => {
    btn.addEventListener('click', () => {
      selectedStaff = staffRoster[+btn.dataset.idx];
      el.querySelector('#staff-name').textContent = selectedStaff.name;
      el.querySelector('#staff-shift').textContent = selectedStaff.shift;
      
      const badge = el.querySelector('#staff-bio-badge');
      if (badge) {
        const isBio = selectedStaff.hasBiometric;
        badge.style.background = isBio ? 'rgba(75,220,161,0.15)' : 'rgba(255,255,255,0.05)';
        badge.style.color = isBio ? 'var(--color-tertiary)' : 'var(--color-on-surface-variant)';
        badge.innerHTML = `
          <span class="material-symbols-outlined" style="font-size:12px;">${isBio ? 'fingerprint' : 'lock'}</span>
          ${isBio ? 'Biometric' : 'PIN'}
        `;
      }

      el.querySelector('#staff-dropdown').style.display = 'none';
      pin = '';
      updatePinDots(el);
    });
  });

  // Keypad input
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

  // Biometric Clock-in Button -> Opens Sensor Modal
  const bioBtn = el.querySelector('#btn-biometric-clockin');
  const bioModal = el.querySelector('#biometric-login-modal');
  const closeBioBtn = el.querySelector('#btn-close-bio-modal');
  const sensorPad = el.querySelector('#bio-sensor-pad');

  if (bioBtn && bioModal) {
    bioBtn.addEventListener('click', () => {
      const subtitle = el.querySelector('#bio-modal-subtitle');
      if (subtitle) {
        subtitle.innerHTML = `Authenticating for <strong class="text-primary">${selectedStaff.name}</strong>`;
      }
      bioModal.style.display = 'flex';
      triggerBiometricAuth(el);
    });
  }

  if (closeBioBtn && bioModal) {
    closeBioBtn.addEventListener('click', () => {
      bioModal.style.display = 'none';
    });
  }

  if (sensorPad) {
    sensorPad.addEventListener('click', () => {
      triggerBiometricAuth(el);
    });
  }
}

/**
 * Trigger biometric verification & clock-in
 */
async function triggerBiometricAuth(el) {
  const statusEl = el.querySelector('#bio-scan-status');
  const sensorPad = el.querySelector('#bio-sensor-pad');

  if (statusEl) {
    statusEl.textContent = 'Scanning fingerprint...';
    statusEl.style.color = 'var(--color-primary)';
  }
  if (sensorPad) {
    sensorPad.classList.add('fingerprint-sensor-pad--scanning');
  }

  try {
    const result = await biometricStore.verifyBiometric(selectedStaff.id);
    
    if (sensorPad) {
      sensorPad.classList.remove('fingerprint-sensor-pad--scanning');
    }

    if (!result.success) {
      if (statusEl) {
        statusEl.textContent = result.error || 'Biometric verification failed';
        statusEl.style.color = 'var(--color-error)';
      }
      showToast(result.error || 'Fingerprint not recognized', 'error');
      return;
    }

    // Success animation & clock in
    if (statusEl) {
      statusEl.textContent = 'Fingerprint Verified! Starting shift...';
      statusEl.style.color = 'var(--color-tertiary)';
    }

    const clockValidation = staffStore.validateClockInByEmployeeId(selectedStaff.id, new Date());
    if (!clockValidation.allowed) {
      showToast(clockValidation.reason, 'error');
      if (statusEl) {
        statusEl.textContent = clockValidation.reason;
        statusEl.style.color = 'var(--color-error)';
      }
      return;
    }

    // Clock in and set active server
    staffStore.clockIn(selectedStaff.id, 'FINGERPRINT', clockValidation.shift);
    posStore.setServer(selectedStaff);

    // Complete login session
    const { role } = await login(selectedStaff.name, selectedStaff.pin || '1234');
    
    setTimeout(() => {
      const bioModal = el.querySelector('#biometric-login-modal');
      if (bioModal) bioModal.style.display = 'none';
      showToast(`Clocked in! Welcome, ${selectedStaff.name}!`, 'success');
      navigate(defaultScreenForRole(role));
    }, 400);

  } catch (err) {
    if (sensorPad) {
      sensorPad.classList.remove('fingerprint-sensor-pad--scanning');
    }
    if (statusEl) {
      statusEl.textContent = err.message || 'Verification failed';
      statusEl.style.color = 'var(--color-error)';
    }
    showToast('Biometric authentication failed', 'error');
  }
}

async function submitPin() {
  if (pin.length < PIN_LENGTH) {
    showToast('Please enter a 4-digit PIN', 'error');
    return;
  }

  // Validate clock-in against schedule
  try {
    const clockValidation = staffStore.validateClockIn(pin, new Date());
    if (!clockValidation.allowed) {
      showToast(clockValidation.reason, 'error');
      pin = '';
      const el = document.getElementById('screen-login');
      if (el) updatePinDots(el);
      return;
    }
    // Use the validated employee info from the store
    selectedStaff = {
      name: clockValidation.employee.name,
      shift: clockValidation.shift
        ? `${clockValidation.shift.startTime} – ${clockValidation.shift.endTime}`
        : selectedStaff.shift,
      pin: clockValidation.employee.pin,
      role: clockValidation.employee.role,
      id: clockValidation.employee.id,
      hasBiometric: biometricStore.isEnrolled(clockValidation.employee.id),
    };
    
    // Clock in and set active server
    staffStore.clockIn(selectedStaff.id, 'PIN', clockValidation.shift);
    posStore.setServer(selectedStaff);

    // Update the display
    const el = document.getElementById('screen-login');
    if (el) {
      const nameEl = el.querySelector('#staff-name');
      const shiftEl = el.querySelector('#staff-shift');
      if (nameEl) nameEl.textContent = selectedStaff.name;
      if (shiftEl) shiftEl.textContent = selectedStaff.shift;
    }
  } catch (err) {
    console.warn('Clock-in validation unavailable, proceeding with legacy auth:', err);
  }

  try {
    const { role } = await login(selectedStaff.name, pin);
    showToast(`Clocked in! Welcome, ${selectedStaff.name}!`, 'success');
    navigate(defaultScreenForRole(role));
  } catch (err) {
    showToast(err.message || 'Invalid PIN', 'error');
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

function getInitials(name) {
  return name.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();
}
