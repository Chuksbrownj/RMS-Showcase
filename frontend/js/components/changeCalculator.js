/**
 * changeCalculator.js — Quick-Access POS Change & Math Calculator
 * 
 * Provides cashiers with an ultra-responsive, high-contrast calculator for
 * calculating cash change, exact differences, and arbitrary mathematical calculations.
 */

import { formatCurrency, getActiveCurrencySymbol } from '../formatCurrency.js';
import { settingsStore } from '../settingsStore.js';
import { posStore } from '../posStore.js';

// Calculator Internal State
let isOpen = false;
let orderTotal = 0;
let tenderedAmount = null;
let calcExpression = '';
let displayValue = '0';
let activeMode = 'change'; // 'change' | 'calc'

let modalOverlayEl = null;

/**
 * Initialize or get the singleton modal container in document.body
 */
function getModalElement() {
  if (!modalOverlayEl) {
    modalOverlayEl = document.getElementById('pos-change-calculator-overlay');
    if (!modalOverlayEl) {
      modalOverlayEl = document.createElement('div');
      modalOverlayEl.id = 'pos-change-calculator-overlay';
      modalOverlayEl.className = 'modal-overlay pos-calc-overlay';
      modalOverlayEl.style.display = 'none';
      document.body.appendChild(modalOverlayEl);
    }
  }
  return modalOverlayEl;
}

/**
 * Open the Change Calculator modal.
 * @param {number} [customOrderTotal] Optional order total override.
 */
export function openChangeCalculator(customOrderTotal) {
  if (typeof customOrderTotal === 'number') {
    orderTotal = Math.max(0, customOrderTotal);
  } else {
    // Dynamically calculate from current POS cart
    try {
      const cart = posStore.getCurrentCart() || [];
      const subtotal = cart.reduce((s, c) => s + ((c.item?.sellingPrice || c.item?.price || 0) * (c.qty || 1)), 0);
      const taxRate = settingsStore.getTaxRate ? settingsStore.getTaxRate() : 0;
      const taxInclusive = settingsStore.isTaxInclusive ? settingsStore.isTaxInclusive() : false;
      const tax = taxInclusive ? 0 : Number((subtotal * (taxRate / 100)).toFixed(2));
      orderTotal = Number((subtotal + tax).toFixed(2));
    } catch (_) {
      orderTotal = 0;
    }
  }

  // If order total is present, default to change calculation mode with blank tendered
  tenderedAmount = null;
  calcExpression = '';
  displayValue = orderTotal > 0 ? String(orderTotal) : '0';
  activeMode = orderTotal > 0 ? 'change' : 'calc';
  isOpen = true;

  renderCalculator();

  const el = getModalElement();
  el.style.display = 'flex';

  // Attach keydown listener
  window.removeEventListener('keydown', handleKeydown);
  window.addEventListener('keydown', handleKeydown);
}

/**
 * Close the calculator modal
 */
export function closeChangeCalculator() {
  isOpen = false;
  const el = getModalElement();
  if (el) el.style.display = 'none';
  window.removeEventListener('keydown', handleKeydown);
}

/**
 * Handle Keyboard Shortcuts
 */
function handleKeydown(e) {
  if (!isOpen) return;

  if (e.key === 'Escape') {
    closeChangeCalculator();
    return;
  }

  if (['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '.'].includes(e.key)) {
    e.preventDefault();
    inputDigit(e.key);
    return;
  }

  if (['+', '-', '*', '/'].includes(e.key)) {
    e.preventDefault();
    const opMap = { '+': '+', '-': '-', '*': '×', '/': '÷' };
    inputOperator(opMap[e.key]);
    return;
  }

  if (e.key === 'Enter' || e.key === '=') {
    e.preventDefault();
    evaluateCalculation();
    return;
  }

  if (e.key === 'Backspace') {
    e.preventDefault();
    handleBackspace();
    return;
  }

  if (e.key.toLowerCase() === 'c') {
    e.preventDefault();
    handleClear();
    return;
  }
}

/* ── Calculator Operations ────────────────────────────────────────────────── */

function inputDigit(val) {
  if (tenderedAmount !== null && activeMode === 'change') {
    // If cashier was viewing change due and types a digit, start fresh input as new tendered amount
    tenderedAmount = null;
    displayValue = val === '.' ? '0.' : val;
  } else if (displayValue === '0' && val !== '.') {
    displayValue = val;
  } else if (displayValue === '00') {
    displayValue = val;
  } else {
    // Prevent multiple decimals in current number segment
    const segments = displayValue.split(/[+\-×÷]/);
    const lastSegment = segments[segments.length - 1] || '';
    if (val === '.' && lastSegment.includes('.')) return;
    displayValue += val;
  }
  renderCalculator();
}

function inputOperator(op) {
  // If we had a calculated change result, use tendered or display as base
  if (displayValue === 'Error' || displayValue === 'Infinity' || displayValue === '-Infinity') {
    displayValue = '0';
  }
  tenderedAmount = null;
  activeMode = 'calc';

  const lastChar = displayValue.slice(-1);
  if (['+', '-', '×', '÷'].includes(lastChar)) {
    displayValue = displayValue.slice(0, -1) + op;
  } else {
    displayValue += op;
  }
  renderCalculator();
}

function handleBackspace() {
  if (tenderedAmount !== null) {
    tenderedAmount = null;
  }
  if (displayValue.length <= 1 || displayValue === 'Error') {
    displayValue = '0';
  } else {
    displayValue = displayValue.slice(0, -1);
  }
  renderCalculator();
}

function handleClear() {
  displayValue = '0';
  calcExpression = '';
  tenderedAmount = null;
  renderCalculator();
}

function evaluateCalculation() {
  try {
    const sanitized = displayValue.replace(/×/g, '*').replace(/÷/g, '/');
    // Only allow digits, operators, dots, parentheses
    if (!/^[0-9+\-*/.() ]+$/.test(sanitized)) {
      displayValue = 'Error';
      renderCalculator();
      return;
    }
    const result = Function(`'use strict'; return (${sanitized})`)();
    if (!Number.isFinite(result)) {
      displayValue = 'Error';
    } else {
      // Format cleanly (max 4 decimal places, trim trailing zeroes)
      displayValue = String(Number(result.toFixed(4)));
    }
  } catch (_) {
    displayValue = 'Error';
  }
  renderCalculator();
}

function applyTenderPreset(amount) {
  tenderedAmount = amount;
  displayValue = String(amount);
  activeMode = 'change';
  renderCalculator();
}

function applyCustomTender() {
  const parsed = parseFloat(displayValue);
  if (!isNaN(parsed) && parsed >= 0) {
    tenderedAmount = parsed;
    activeMode = 'change';
    renderCalculator();
  }
}

function useOrderTotalAsBase() {
  tenderedAmount = null;
  displayValue = String(orderTotal);
  renderCalculator();
}

/* ── UI Rendering ────────────────────────────────────────────────────────── */

function getPresetBills() {
  const sym = getActiveCurrencySymbol();
  if (sym === '₦') {
    return [
      { label: `${sym}1,000`, value: 1000 },
      { label: `${sym}2,000`, value: 2000 },
      { label: `${sym}5,000`, value: 5000 },
      { label: `${sym}10,000`, value: 10000 },
      { label: `${sym}20,000`, value: 20000 },
    ];
  }
  return [
    { label: `${sym}10`, value: 10 },
    { label: `${sym}20`, value: 20 },
    { label: `${sym}50`, value: 50 },
    { label: `${sym}100`, value: 100 },
    { label: `${sym}200`, value: 200 },
  ];
}

function renderCalculator() {
  const el = getModalElement();
  if (!el) return;

  const changeDue = tenderedAmount !== null ? tenderedAmount - orderTotal : null;
  const isSufficient = changeDue !== null ? changeDue >= 0 : true;
  const presets = getPresetBills();

  el.innerHTML = `
  <div class="pos-calc-card card" style="background:#141414; border:1px solid var(--color-surface-container-high); border-radius:24px; width:380px; max-width:96vw; padding:20px; box-shadow:0 25px 60px rgba(0,0,0,0.8); display:flex; flex-direction:column; gap:14px; position:relative; overflow:hidden;">
    
    <!-- Header -->
    <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid rgba(255,255,255,0.08); padding-bottom:12px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <div style="width:36px; height:36px; border-radius:10px; background:rgba(255,183,3,0.15); display:flex; align-items:center; justify-content:center; color:#FFB703;">
          <span class="material-symbols-outlined" style="font-size:22px;">calculate</span>
        </div>
        <div>
          <h3 class="text-headline-sm" style="font-size:16px; margin:0; color:#FFFFFF; font-weight:700;">Change Calculator</h3>
          <p class="text-label-md text-on-surface-variant" style="margin:0; font-size:11px;">Quick tender & arithmetic</p>
        </div>
      </div>

      <div style="display:flex; align-items:center; gap:8px;">
        <button id="pos-calc-close-btn" class="btn-icon" style="width:32px; height:32px; border-radius:8px; background:rgba(255,255,255,0.05); color:var(--color-on-surface-variant); cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Close (Esc)">
          <span class="material-symbols-outlined" style="font-size:18px;">close</span>
        </button>
      </div>
    </div>

    <!-- Order Total Banner & Quick Action -->
    <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.07); border-radius:14px; padding:10px 14px; display:flex; justify-content:space-between; align-items:center;">
      <div>
        <div class="text-label-md" style="color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase; letter-spacing:0.04em;">Order Total Due</div>
        <div style="font-family:var(--font-mono); font-size:16px; font-weight:700; color:#FFB703;">
          ${formatCurrency(orderTotal)}
        </div>
      </div>
      <button id="pos-calc-use-total-btn" class="btn btn-secondary btn-sm" style="font-size:11px; padding:5px 10px; border-radius:8px; background:rgba(255,183,3,0.12); color:#FFB703; border:1px solid rgba(255,183,3,0.3); font-weight:600;" title="Use active order total as base amount">
        Use Order Total
      </button>
    </div>

    <!-- Main High-Contrast Display Box -->
    <div style="background:#080808; border:1px solid rgba(255,255,255,0.1); border-radius:16px; padding:14px 16px; text-align:right; display:flex; flex-direction:column; justify-content:space-between; min-height:88px; box-shadow:inset 0 2px 6px rgba(0,0,0,0.6);">
      
      <!-- Top Row: Mode & Context Subtext -->
      <div style="display:flex; justify-content:space-between; align-items:center; font-size:11px;">
        <span style="font-weight:600; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em;">
          ${tenderedAmount !== null ? `Tendered: ${formatCurrency(tenderedAmount)}` : 'Entry / Formula'}
        </span>
        <span style="color:var(--color-on-surface-variant); font-family:var(--font-mono);">
          ${tenderedAmount !== null ? `Due: ${formatCurrency(orderTotal)}` : ''}
        </span>
      </div>

      <!-- Main Result Readout -->
      <div style="margin-top:4px;">
        ${tenderedAmount !== null ? `
          <div style="display:flex; justify-content:space-between; align-items:flex-end;">
            <span style="font-size:11px; font-weight:700; text-transform:uppercase; color:${isSufficient ? '#4BDCA1' : '#FF6B35'}; letter-spacing:0.04em;">
              ${isSufficient ? 'Change to Return:' : 'Short by:'}
            </span>
            <span style="font-family:var(--font-mono); font-size:26px; font-weight:800; color:${isSufficient ? '#4BDCA1' : '#FF6B35'}; line-height:1;">
              ${formatCurrency(Math.abs(changeDue))}
            </span>
          </div>
        ` : `
          <div style="font-family:var(--font-mono); font-size:26px; font-weight:700; color:#FFFFFF; word-break:break-all; line-height:1.1;">
            ${displayValue}
          </div>
        `}
      </div>
    </div>

    <!-- Quick Tender Preset Chips -->
    <div style="display:flex; flex-direction:column; gap:6px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span class="text-label-md text-on-surface-variant" style="font-size:10px; text-transform:uppercase; letter-spacing:0.06em; font-weight:600;">
          Quick Cash Tender
        </span>
        <button id="pos-calc-exact-btn" style="background:none; border:none; color:#FFB703; font-size:11px; font-weight:600; cursor:pointer; padding:0;" title="Tender exact order total">
          Exact Amount (${formatCurrency(orderTotal)})
        </button>
      </div>

      <div style="display:grid; grid-template-columns:repeat(5, 1fr); gap:6px;">
        ${presets.map(p => `
          <button class="pos-calc-preset-btn" data-val="${p.value}" style="padding:7px 2px; font-size:11px; font-weight:700; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.1); color:#FFFFFF; border-radius:8px; cursor:pointer; font-family:var(--font-mono); transition:all 0.15s;" onmouseover="this.style.background='rgba(255,183,3,0.18)'; this.style.borderColor='#FFB703'; this.style.color='#FFB703';" onmouseout="this.style.background='rgba(255,255,255,0.06)'; this.style.borderColor='rgba(255,255,255,0.1)'; this.style.color='#FFFFFF';">
            ${p.label}
          </button>
        `).join('')}
      </div>
    </div>

    <!-- Calculator Keypad (4x5 Matrix) -->
    <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:8px;">
      <!-- Row 1: Clear, Clear Entry, Backspace, Divide -->
      <button class="pos-calc-key" data-key="C" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:14px; background:rgba(220,38,38,0.18); color:var(--color-error); border:1px solid rgba(220,38,38,0.3); cursor:pointer;">C</button>
      <button class="pos-calc-key" data-key="CE" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:14px; background:rgba(255,255,255,0.06); color:var(--color-on-surface-variant); border:1px solid rgba(255,255,255,0.08); cursor:pointer;">CE</button>
      <button class="pos-calc-key" data-key="BACKSPACE" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:14px; background:rgba(255,255,255,0.06); color:var(--color-on-surface-variant); border:1px solid rgba(255,255,255,0.08); cursor:pointer; display:flex; align-items:center; justify-content:center;">
        <span class="material-symbols-outlined" style="font-size:18px;">backspace</span>
      </button>
      <button class="pos-calc-key" data-key="÷" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">÷</button>

      <!-- Row 2: 7, 8, 9, Multiply -->
      <button class="pos-calc-key" data-key="7" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">7</button>
      <button class="pos-calc-key" data-key="8" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">8</button>
      <button class="pos-calc-key" data-key="9" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">9</button>
      <button class="pos-calc-key" data-key="×" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">×</button>

      <!-- Row 3: 4, 5, 6, Subtract -->
      <button class="pos-calc-key" data-key="4" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">4</button>
      <button class="pos-calc-key" data-key="5" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">5</button>
      <button class="pos-calc-key" data-key="6" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">6</button>
      <button class="pos-calc-key" data-key="-" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">−</button>

      <!-- Row 4: 1, 2, 3, Add -->
      <button class="pos-calc-key" data-key="1" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">1</button>
      <button class="pos-calc-key" data-key="2" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">2</button>
      <button class="pos-calc-key" data-key="3" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">3</button>
      <button class="pos-calc-key" data-key="+" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">+</button>

      <!-- Row 5: 0, 00, ., Equals / Compute Change -->
      <button class="pos-calc-key" data-key="0" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">0</button>
      <button class="pos-calc-key" data-key="00" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">00</button>
      <button class="pos-calc-key" data-key="." style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">.</button>
      <button class="pos-calc-key" data-key="=" style="padding:12px 0; border-radius:12px; font-weight:800; font-size:18px; background:#FFB703; color:#141210; border:none; cursor:pointer; box-shadow:0 4px 12px rgba(255,183,3,0.35);">=</button>
    </div>

    <!-- Bottom Change Calculator Action Trigger -->
    <div style="display:flex; gap:8px; margin-top:2px;">
      <button id="pos-calc-calculate-change-btn" class="btn btn-full" style="height:42px; font-size:13px; font-weight:700; background:rgba(75,220,161,0.18); color:#4BDCA1; border:1px solid rgba(75,220,161,0.35); border-radius:12px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px;">price_check</span>
        <span>Compute Change (${formatCurrency(orderTotal)})</span>
      </button>
    </div>

  </div>`;

  bindModalEvents(el);
}

function bindModalEvents(el) {
  // Close buttons & overlay click
  el.querySelector('#pos-calc-close-btn')?.addEventListener('click', closeChangeCalculator);
  el.addEventListener('click', (e) => {
    if (e.target === el) closeChangeCalculator();
  });

  // Use Order Total button
  el.querySelector('#pos-calc-use-total-btn')?.addEventListener('click', useOrderTotalAsBase);

  // Exact Total button
  el.querySelector('#pos-calc-exact-btn')?.addEventListener('click', () => {
    applyTenderPreset(orderTotal);
  });

  // Preset bill buttons
  el.querySelectorAll('.pos-calc-preset-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const val = parseFloat(btn.dataset.val);
      if (!isNaN(val)) applyTenderPreset(val);
    });
  });

  // Keypad keys
  el.querySelectorAll('.pos-calc-key').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      if (key === 'C') {
        handleClear();
      } else if (key === 'CE') {
        displayValue = '0';
        tenderedAmount = null;
        renderCalculator();
      } else if (key === 'BACKSPACE') {
        handleBackspace();
      } else if (['+', '-', '×', '÷'].includes(key)) {
        inputOperator(key);
      } else if (key === '=') {
        if (displayValue.includes('+') || displayValue.includes('-') || displayValue.includes('×') || displayValue.includes('÷')) {
          evaluateCalculation();
        } else {
          // If pure number, treat = as compute change
          applyCustomTender();
        }
      } else {
        inputDigit(key);
      }
    });
  });

  // Bottom Compute Change Button
  el.querySelector('#pos-calc-calculate-change-btn')?.addEventListener('click', () => {
    if (displayValue.includes('+') || displayValue.includes('-') || displayValue.includes('×') || displayValue.includes('÷')) {
      evaluateCalculation();
    }
    applyCustomTender();
  });
}
