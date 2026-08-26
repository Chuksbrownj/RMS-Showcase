/**
 * screens/login.js — Employee PIN Login Screen
 * Design source: employee_pin_login/code.html (Midnight Service Design DNA)
 *
 * Flow:
 *   1. User selector (dropdown stub — expands to list later)
 *   2. 6-digit PIN entry with on-screen keypad
 *   3. "Start Shift" → calls auth.login() → navigates to role home
 */

import { login, defaultScreenForRole } from '../auth.js';
import { navigate }                     from '../router.js';
import { showToast }                    from '../main.js';

let pin = '';
const PIN_LENGTH = 4;

const STAFF_ROSTER = [
  { name: 'Jenny Wilson',    shift: '08:00 AM – 04:00 PM', pin: '1234', role: 'WAITER' },
  { name: 'Marco Esposito',  shift: '04:00 PM – 12:00 AM', pin: '5678', role: 'CHEF_BARTENDER' },
  { name: 'Sam Okafor',      shift: '09:00 AM – 05:00 PM', pin: '9999', role: 'MANAGER' },
  { name: 'Superadmin Root', shift: 'All Day',              pin: '0000', role: 'SUPERADMIN' },
];

let selectedStaff = STAFF_ROSTER[0];

export function mountLogin(el) {
  pin = '';
  el.innerHTML = renderLogin();
  bindLoginEvents(el);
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
        <div style="width:100%;max-width:380px;display:flex;flex-direction:column;align-items:center;gap:32px;">

          <!-- Header -->
          <div style="text-align:center;">
            <div style="width:64px;height:64px;margin:0 auto 16px;background:var(--color-surface-container-high);border-radius:50%;display:flex;align-items:center;justify-content:center;border:1px solid var(--color-outline-variant);">
              <span class="material-symbols-outlined" style="font-size:32px;color:var(--color-primary);">dining</span>
            </div>
            <h1 style="font-size:var(--text-headline-xl-size);font-weight:700;color:var(--color-primary);">Employee Login</h1>
            <p style="font-size:var(--text-body-sm-size);color:var(--color-on-surface-variant);margin-top:6px;">Choose your account to start your shift.</p>
          </div>

          <!-- Staff Selector -->
          <div style="position:relative;width:100%;">
            <button id="staff-selector" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:16px;background:var(--color-surface-container-high);border-radius:var(--radius-xl);border:1px solid var(--color-surface-variant);cursor:pointer;transition:background var(--duration-base);" aria-haspopup="listbox">
              <div style="display:flex;align-items:center;gap:16px;">
                <div class="avatar avatar--md avatar--initials">${getInitials(selectedStaff.name)}</div>
                <div style="text-align:left;">
                  <div style="font-weight:600;color:var(--color-on-surface);" id="staff-name">${selectedStaff.name}</div>
                  <div class="text-label-md" style="color:var(--color-on-surface-variant);" id="staff-shift">${selectedStaff.shift}</div>
                </div>
              </div>
              <span class="material-symbols-outlined" style="color:var(--color-on-surface-variant);">expand_more</span>
            </button>
            <!-- Dropdown -->
            <div id="staff-dropdown" style="display:none;position:absolute;top:calc(100% + 8px);left:0;right:0;background:var(--color-surface-container-high);border:1px solid var(--color-surface-bright);border-radius:var(--radius-xl);z-index:50;overflow:hidden;box-shadow:var(--shadow-modal);">
              ${STAFF_ROSTER.map((s, i) => `
                <button data-idx="${i}" class="staff-option" style="width:100%;display:flex;align-items:center;gap:12px;padding:12px 16px;background:transparent;border:none;cursor:pointer;transition:background var(--duration-fast);text-align:left;">
                  <div class="avatar avatar--sm avatar--initials">${getInitials(s.name)}</div>
                  <div>
                    <div style="font-size:var(--text-body-sm-size);font-weight:600;color:var(--color-on-surface);">${s.name}</div>
                    <div class="text-label-md" style="color:var(--color-on-surface-variant);">${s.role}</div>
                  </div>
                </button>
              `).join('')}
            </div>
          </div>

          <!-- PIN Entry -->
          <div style="width:100%;">
            <p style="text-align:center;font-size:var(--text-body-sm-size);color:var(--color-on-surface-variant);margin-bottom:20px;">Enter your PIN to start your shift.</p>

            <!-- PIN Dots -->
            <div style="display:flex;justify-content:center;gap:12px;margin-bottom:32px;" id="pin-dots">
              ${Array.from({ length: PIN_LENGTH }, (_, i) => `
                <div class="pin-dot" id="dot-${i}"><div class="pin-dot__fill"></div></div>
              `).join('')}
            </div>

            <!-- Keypad -->
            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:16px;max-width:280px;margin:0 auto 32px;" id="keypad">
              ${[1,2,3,4,5,6,7,8,9,'',0,'⌫'].map(k => `
                <button class="keypad-btn" data-key="${k}">${k}</button>
              `).join('')}
            </div>

            <!-- Start Shift Button -->
            <button id="start-shift-btn" class="btn btn-primary btn-full" style="font-size:var(--text-headline-sm-size); background: #FFB703; color: #412d00;">
              Start Shift
            </button>
          </div>

        </div>
      </section>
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
      selectedStaff = STAFF_ROSTER[+btn.dataset.idx];
      el.querySelector('#staff-name').textContent  = selectedStaff.name;
      el.querySelector('#staff-shift').textContent = selectedStaff.shift;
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

  // Submit
  el.querySelector('#start-shift-btn').addEventListener('click', submitPin);
}

async function submitPin() {
  if (pin.length < PIN_LENGTH) {
    showToast('Please enter a 4-digit PIN', 'error');
    return;
  }
  try {
    const { role } = await login(selectedStaff.name, pin);
    showToast(`Welcome, ${selectedStaff.name}!`, 'success');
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
