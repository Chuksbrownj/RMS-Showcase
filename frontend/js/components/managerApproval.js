/**
 * managerApproval.js — Manager Authorization & Security Override Component
 * 
 * Intercepts high-risk cashier operations (order voids, discounts > 15%, manual price overrides,
 * and no-sale cash drawer openings) and requires Manager/Superadmin PIN or Biometric verification.
 */

import { staffStore } from '../staffStore.js';
import { biometricStore } from '../biometricStore.js';
import { auditStore } from '../auditStore.js';
import { showToast } from '../main.js';
import { getToken } from '../auth.js';

let modalOverlayEl = null;
let currentApprovalRequest = null;
let enteredPin = '';

const PRESET_REASONS = {
  DISCOUNT: [
    'VIP Customer Loyalty',
    'Manager Courtesy',
    'Service Recovery / Wait Delay',
    'Promotional Match',
    'Staff Meal Discount'
  ],
  VOID: [
    'Customer Cancelled / Left',
    'Spill / Kitchen Mistake',
    'Duplicate Ticket Entry',
    'Wrong Table Assigned',
    'Payment Problem'
  ],
  PRICE_OVERRIDE: [
    'Manager Authorized Promo',
    'Custom Portion / Add-on',
    'Happy Hour Special',
    'VIP Menu Pricing'
  ],
  DRAWER_OPEN: [
    'Making Change / Bill Exchange',
    'Drawer Audit Inspection',
    'Petty Cash Float Adjustment',
    'Drop Box Transfer'
  ]
};

function getModalElement() {
  if (!modalOverlayEl) {
    modalOverlayEl = document.getElementById('pos-manager-approval-overlay');
    if (!modalOverlayEl) {
      modalOverlayEl = document.createElement('div');
      modalOverlayEl.id = 'pos-manager-approval-overlay';
      modalOverlayEl.className = 'modal-overlay pos-mgr-overlay';
      modalOverlayEl.style.display = 'none';
      modalOverlayEl.style.zIndex = '11000';
      document.body.appendChild(modalOverlayEl);
    }
  }
  return modalOverlayEl;
}

/**
 * Prompt for manager authorization.
 * @param {Object} options
 * @param {string} options.action 'DISCOUNT_APPROVAL' | 'VOID_ORDER' | 'PRICE_OVERRIDE' | 'NO_SALE_DRAWER'
 * @param {string} options.title Short title e.g. "Authorize High Discount"
 * @param {string} options.details Context info e.g. "Discount of 25% ($22.50) on Order #104"
 * @param {string} [options.requesterName] Name of active cashier
 * @param {string} [options.requesterId] ID of active cashier
 * @param {Function} options.onApproved Callback when authorized
 * @param {Function} [options.onCancelled] Callback when dismissed
 */
export function requestManagerApproval({ action, title, details, requesterName, requesterId, onApproved, onCancelled }) {
  currentApprovalRequest = {
    action: action || 'SECURITY_OVERRIDE',
    title: title || 'Manager Approval Required',
    details: details || 'A supervisor authorization is required for this action.',
    requesterName: requesterName || 'Cashier Staff',
    requesterId: requesterId || 'staff',
    reason: getInitialReason(action),
    onApproved: onApproved || (() => { }),
    onCancelled: onCancelled || (() => { })
  };

  enteredPin = '';
  renderApprovalModal();

  const el = getModalElement();
  el.style.display = 'flex';

  window.removeEventListener('keydown', handleKeydown);
  window.addEventListener('keydown', handleKeydown);
}

export function closeManagerApproval() {
  const el = getModalElement();
  if (el) el.style.display = 'none';
  window.removeEventListener('keydown', handleKeydown);
  if (currentApprovalRequest && currentApprovalRequest.onCancelled) {
    currentApprovalRequest.onCancelled();
  }
  currentApprovalRequest = null;
  enteredPin = '';
}

function getInitialReason(action) {
  if (action === 'DISCOUNT_APPROVAL') return PRESET_REASONS.DISCOUNT[0];
  if (action === 'VOID_ORDER') return PRESET_REASONS.VOID[0];
  if (action === 'PRICE_OVERRIDE') return PRESET_REASONS.PRICE_OVERRIDE[0];
  if (action === 'NO_SALE_DRAWER') return PRESET_REASONS.DRAWER_OPEN[0];
  return 'Manager Authorized';
}

function handleKeydown(e) {
  if (!currentApprovalRequest) return;
  if (e.key === 'Escape') {
    closeManagerApproval();
    return;
  }
  if (/^[0-9]$/.test(e.key)) {
    e.preventDefault();
    handlePinDigit(e.key);
    return;
  }
  if (e.key === 'Backspace') {
    e.preventDefault();
    enteredPin = enteredPin.slice(0, -1);
    renderPinDisplay();
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    verifyPinAuth();
    return;
  }
}

function handlePinDigit(d) {
  if (enteredPin.length >= 6) return;
  enteredPin += d;
  renderPinDisplay();
  if (enteredPin.length === 4) {
    // Auto-verify on 4-digit entry
    setTimeout(() => {
      if (enteredPin && currentApprovalRequest) verifyPinAuth();
    }, 120);
  }
}

function renderPinDisplay() {
  const dots = document.getElementById('pos-mgr-pin-dots');
  if (!dots) return;
  const pinLength = enteredPin.length;
  dots.innerHTML = Array(4).fill(0).map((_, i) => `
    <div style="width:14px; height:14px; border-radius:50%; background:${i < pinLength ? '#FFB703' : 'rgba(255,255,255,0.15)'}; border:1px solid ${i < pinLength ? '#FFB703' : 'rgba(255,255,255,0.3)'}; transition:all 0.15s; box-shadow:${i < pinLength ? '0 0 8px rgba(255,183,3,0.6)' : 'none'};"></div>
  `).join('');
}

async function verifyPinAuth() {
  if (!currentApprovalRequest) return;

  if (!enteredPin) {
    showToast('Enter manager PIN', 'error');
    return;
  }

  try {
    const res = await fetch('/api/v1/auth/override', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getToken()}`
      },
      body: JSON.stringify({
        pin: enteredPin,
        action: currentApprovalRequest.action,
        context: currentApprovalRequest.details || currentApprovalRequest.reason || ''
      })
    });

    if (!res.ok) {
      let errMsg = 'Authorization failed';
      try {
        const errData = await res.json();
        if (errData.error) errMsg = errData.error;
      } catch (e) { }

      showToast(errMsg, 'error');
      shakeModal();
      enteredPin = '';
      renderPinDisplay();
      return;
    }

    const data = await res.json();
    const manager = data.manager;

    // The backend now enforces role checking and workspace isolation.
    // If we received a 200 OK and manager details, it is fully authorized.

    // Attach pin so callers can pass it to backend actions if needed
    manager.pin = enteredPin;
    // And the signed approval, which is what the action actually presents. It
    // covers the fingerprint path too, where there is no PIN to send.
    manager.approval = data.approval || '';

    // Successful Authorization
    completeAuthorization(manager, 'PIN_AUTH');
  } catch (err) {
    console.error('[ManagerApproval] Error verifying PIN:', err);
    showToast('Network error verifying PIN', 'error');
  }
}

  async function triggerBiometricAuth() {
    try {
      showToast('Place manager finger on the ZKTeco scanner...', 'info');
      const verifyRes = await biometricStore.verifyBiometric();
      if (!verifyRes || !verifyRes.success || !verifyRes.employeeId) {
        showToast((verifyRes && verifyRes.error) ? `${verifyRes.error} - enter your PIN instead` : 'Fingerprint not recognized - enter your PIN instead', 'error');
        return;
      }

      const emp = staffStore.getEmployeeById(verifyRes.employeeId) || {
        id: verifyRes.employeeId,
        name: verifyRes.employeeName || 'Manager',
        role: verifyRes.role || 'MANAGER',
      };
      const roleUpper = String(emp.role || verifyRes.role || '').toUpperCase();
      if (roleUpper !== 'SUPERADMIN' && roleUpper !== 'MANAGER' && roleUpper !== 'ADMIN') {
        showToast('Scanned fingerprint does not belong to a Manager or Superadmin', 'error');
        return;
      }

      const res = await fetch('/api/v1/auth/override', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${getToken()}` },
        body: JSON.stringify({
          method: 'biometric',
          managerId: emp.id,
          action: currentApprovalRequest?.action || 'SECURITY_OVERRIDE',
          context: currentApprovalRequest?.details || ''
        })
      });

      if (!res.ok) {
        let errMsg = 'Fingerprint approval was not accepted';
        try {
          const d = await res.json();
          if (d.error) errMsg = d.error;
        } catch (_) { }
        showToast(`${errMsg} - enter your PIN instead`, 'error');
        enteredPin = '';
        renderPinDisplay();
        return;
      }

      const data = await res.json();
      const manager = { ...emp, approval: data.approval || '' };
      completeAuthorization(manager, 'BIOMETRIC');
    } catch (err) {
      console.error('[ManagerApproval] Biometric error:', err);
      showToast('Biometric verification failed - enter PIN instead', 'error');
    }
  }

function completeAuthorization(manager, authorizedVia) {
  if (!currentApprovalRequest) return;

  const req = currentApprovalRequest;

  // Log in auditStore
  auditStore.logManagerOverride({
    action: req.action,
    reason: req.reason,
    details: req.details,
    managerId: manager.id,
    managerName: manager.name,
    requesterId: req.requesterId,
    requesterName: req.requesterName,
    authorizedVia
  });

  showToast(`Authorized by ${manager.name} (${manager.role})`, 'success');

  const onApprovedCallback = req.onApproved;
  currentApprovalRequest = null;
  enteredPin = '';

  const el = getModalElement();
  if (el) el.style.display = 'none';
  window.removeEventListener('keydown', handleKeydown);

  if (onApprovedCallback) {
    onApprovedCallback({
      manager,
      reason: req.reason,
      authorizedVia
    });
  }
}

function shakeModal() {
  const card = document.querySelector('.pos-mgr-card');
  if (card) {
    card.classList.add('pos-shake');
    setTimeout(() => card.classList.remove('pos-shake'), 400);
  }
}

function renderApprovalModal() {
  const el = getModalElement();
  if (!el || !currentApprovalRequest) return;

  const req = currentApprovalRequest;
  const reasonList = PRESET_REASONS[
    req.action === 'DISCOUNT_APPROVAL' ? 'DISCOUNT' :
      req.action === 'VOID_ORDER' ? 'VOID' :
        req.action === 'PRICE_OVERRIDE' ? 'PRICE_OVERRIDE' :
          req.action === 'NO_SALE_DRAWER' ? 'DRAWER_OPEN' : 'DISCOUNT'
  ] || PRESET_REASONS.DISCOUNT;

  el.innerHTML = `
  <div class="pos-mgr-card card" style="background:#141414; border:1px solid var(--color-surface-container-high); border-radius:24px; width:400px; max-width:96vw; padding:24px; box-shadow:0 30px 70px rgba(0,0,0,0.85); display:flex; flex-direction:column; gap:16px; position:relative; overflow:hidden;">
    
    <!-- Security Shield Top Banner -->
    <div style="display:flex; justify-content:space-between; align-items:flex-start; border-bottom:1px solid rgba(255,255,255,0.08); padding-bottom:14px;">
      <div style="display:flex; align-items:center; gap:12px;">
        <div style="width:42px; height:42px; border-radius:12px; background:rgba(255,183,3,0.15); display:flex; align-items:center; justify-content:center; color:#FFB703; border:1px solid rgba(255,183,3,0.3);">
          <span class="material-symbols-outlined" style="font-size:24px;">admin_panel_settings</span>
        </div>
        <div>
          <h3 class="text-headline-sm" style="font-size:16px; color:#FFFFFF; margin:0; font-weight:700;">${req.title}</h3>
          <p class="text-label-md text-on-surface-variant" style="margin:0; font-size:11px;">Manager authorization required</p>
        </div>
      </div>
      <button id="pos-mgr-close-btn" class="btn-icon" style="width:32px; height:32px; border-radius:8px; background:rgba(255,255,255,0.05); color:var(--color-on-surface-variant); cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Cancel (Esc)">
        <span class="material-symbols-outlined" style="font-size:18px;">close</span>
      </button>
    </div>

    <!-- Action Details Context Box -->
    <div style="background:rgba(255,183,3,0.06); border:1px solid rgba(255,183,3,0.2); border-radius:14px; padding:12px 14px;">
      <div style="display:flex; justify-content:space-between; font-size:11px; margin-bottom:4px;">
        <span style="color:#FFB703; font-weight:700; text-transform:uppercase; letter-spacing:0.04em;">Requested Action</span>
        <span style="color:var(--color-on-surface-variant);">Staff: <strong>${req.requesterName}</strong></span>
      </div>
      <div style="font-size:13px; font-weight:600; color:#FFFFFF; line-height:1.4;">
        ${req.details}
      </div>
    </div>

    <!-- Reason Selector -->
    <div>
      <label class="text-label-md text-on-surface-variant block mb-1" style="font-size:11px; text-transform:uppercase; letter-spacing:0.05em; font-weight:600;">
        Override Reason
      </label>
      <select id="pos-mgr-reason-select" class="input" style="width:100%; font-size:13px; padding:8px 12px; border-radius:10px; background:#1e1e1e; color:#FFFFFF; border:1px solid rgba(255,255,255,0.12);">
        ${reasonList.map(r => `<option value="${r}" ${r === req.reason ? 'selected' : ''}>${r}</option>`).join('')}
      </select>
    </div>

   <!-- 
  1-Touch Biometric Option 
  <button id="pos-mgr-bio-btn" class="btn btn-full" style="height:44px; background:rgba(75,220,161,0.12); border:1px dashed #4BDCA1; color:#4BDCA1; font-weight:600; font-size:13px; border-radius:12px; display:flex; align-items:center; justify-content:center; gap:8px; cursor:pointer; transition:all 0.15s;">
    <span class="material-symbols-outlined" style="font-size:22px;">fingerprint</span>
    <span>Touch Sensor for 1-Touch Approval</span> 
  </button> 
-->

    <!-- PIN Entry Divider -->
    <div style="display:flex; align-items:center; gap:10px;">
      <div style="height:1px; flex:1; background:rgba(255,255,255,0.1);"></div>
      <span class="text-label-md text-on-surface-variant" style="font-size:10px; text-transform:uppercase; letter-spacing:0.06em;">Or Enter Manager PIN</span>
      <div style="height:1px; flex:1; background:rgba(255,255,255,0.1);"></div>
    </div>

    <!-- PIN Dots Readout -->
    <div style="display:flex; justify-content:center; align-items:center; gap:14px; padding:6px 0;">
      <div id="pos-mgr-pin-dots" style="display:flex; gap:12px;">
        <!-- Populated via renderPinDisplay -->
      </div>
    </div>

    <!-- Numpad (3x4 Matrix) -->
    <div style="display:grid; grid-template-columns:repeat(3, 1fr); gap:8px;">
      ${['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => `
        <button class="pos-mgr-num-key" data-digit="${d}" style="padding:12px 0; border-radius:12px; font-size:16px; font-weight:700; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer; font-family:var(--font-mono); transition:all 0.1s;">
          ${d}
        </button>
      `).join('')}
      <button id="pos-mgr-clear-pin" style="padding:12px 0; border-radius:12px; font-size:13px; font-weight:700; background:rgba(220,38,38,0.15); color:var(--color-error); border:1px solid rgba(220,38,38,0.25); cursor:pointer;">
        Clear
      </button>
      <button class="pos-mgr-num-key" data-digit="0" style="padding:12px 0; border-radius:12px; font-size:16px; font-weight:700; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer; font-family:var(--font-mono);">
        0
      </button>
      <button id="pos-mgr-submit-pin" style="padding:12px 0; border-radius:12px; font-size:14px; font-weight:800; background:#FFB703; color:#141210; border:none; cursor:pointer; box-shadow:0 4px 12px rgba(255,183,3,0.3);">
        Authorize
      </button>
    </div>

  </div>`;

  renderPinDisplay();
  bindModalEvents(el);
}

function bindModalEvents(el) {
  el.querySelector('#pos-mgr-close-btn')?.addEventListener('click', closeManagerApproval);
  el.addEventListener('click', (e) => {
    if (e.target === el) closeManagerApproval();
  });

  el.querySelector('#pos-mgr-reason-select')?.addEventListener('change', (e) => {
    if (currentApprovalRequest) {
      currentApprovalRequest.reason = e.target.value;
    }
  });

  el.querySelector('#pos-mgr-bio-btn')?.addEventListener('click', triggerBiometricAuth);

  el.querySelectorAll('.pos-mgr-num-key').forEach(btn => {
    btn.addEventListener('click', () => {
      handlePinDigit(btn.dataset.digit);
    });
  });

  el.querySelector('#pos-mgr-clear-pin')?.addEventListener('click', () => {
    enteredPin = '';
    renderPinDisplay();
  });

  el.querySelector('#pos-mgr-submit-pin')?.addEventListener('click', verifyPinAuth);
}
