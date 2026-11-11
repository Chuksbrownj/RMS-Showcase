/**
 * changeCalculator.js — Quick-Access POS Change & Math Calculator
 * 
 * Provides cashiers with an ultra-responsive, high-contrast calculator for
 * calculating cash change, exact differences, and arbitrary mathematical calculations.
 * Uses in-place DOM updates so input is 100% smooth and flicker-free.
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
let lastRenderedCurrencySym = null;

// Drag State
let dragX = 0;
let dragY = 0;
let initialMouseX = 0;
let initialMouseY = 0;
let isDragging = false;

function ensureCalcStyles() {
  if (document.getElementById('pos-calc-smooth-styles')) return;
  const style = document.createElement('style');
  style.id = 'pos-calc-smooth-styles';
  style.textContent = `
    #pos-change-calculator-overlay .pos-calc-card {
      transition: none !important;
      animation: none !important;
      will-change: transform;
      backface-visibility: hidden;
    }
    #pos-change-calculator-overlay .pos-calc-preset-btn {
      padding: 7px 2px;
      font-size: 11px;
      font-weight: 700;
      background: rgba(255,255,255,0.06);
      border: 1px solid rgba(255,255,255,0.1);
      color: #FFFFFF;
      border-radius: 8px;
      cursor: pointer;
      font-family: var(--font-mono);
      transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
    }
    #pos-change-calculator-overlay .pos-calc-preset-btn:hover,
    #pos-change-calculator-overlay .pos-calc-preset-btn:focus-visible {
      background: rgba(255,183,3,0.18) !important;
      border-color: #FFB703 !important;
      color: #FFB703 !important;
      outline: none;
    }
    #pos-change-calculator-overlay .pos-calc-key {
      transition: background 0.1s ease, transform 0.06s ease, box-shadow 0.1s ease;
      user-select: none;
    }
    #pos-change-calculator-overlay .pos-calc-key:active {
      transform: scale(0.97);
    }
    #pos-change-calculator-overlay button:focus-visible {
      outline: 2px solid #FFB703 !important;
      outline-offset: 2px !important;
    }
  `;
  document.head.appendChild(style);
}

/**
 * Initialize or get the singleton modal container in document.body
 */
function getModalElement() {
  ensureCalcStyles();
  if (!modalOverlayEl) {
    modalOverlayEl = document.getElementById('pos-change-calculator-overlay');
    if (!modalOverlayEl) {
      modalOverlayEl = document.createElement('div');
      modalOverlayEl.id = 'pos-change-calculator-overlay';
      modalOverlayEl.className = 'pos-calc-container';
      modalOverlayEl.setAttribute('role', 'dialog');
      modalOverlayEl.setAttribute('aria-label', 'Change Calculator');
      modalOverlayEl.style.position = 'fixed';
      modalOverlayEl.style.bottom = '24px';
      modalOverlayEl.style.left = '24px';
      modalOverlayEl.style.zIndex = '99999';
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
    // Dynamically calculate from current POS cart (including extra charges)
    try {
      if (posStore && typeof posStore.calculateCartTotals === 'function') {
        const totals = posStore.calculateCartTotals();
        orderTotal = Number((totals.total || 0).toFixed(2));
      } else {
        const cart = posStore.getCurrentCart() || [];
        const subtotal = cart.reduce((s, c) => s + ((c.item?.sellingPrice || c.item?.price || 0) * (c.qty || 1)), 0);
        const taxRate = settingsStore.getTaxRate ? settingsStore.getTaxRate() : 0;
        const taxInclusive = settingsStore.isTaxInclusive ? settingsStore.isTaxInclusive() : false;
        const tax = taxInclusive ? 0 : Number((subtotal * (taxRate / 100)).toFixed(2));
        orderTotal = Number((subtotal + tax).toFixed(2));
      }
    } catch (_) {
      orderTotal = 0;
    }
  }

  tenderedAmount = null;
  calcExpression = '';
  displayValue = orderTotal > 0 ? String(orderTotal) : '0';
  activeMode = orderTotal > 0 ? 'change' : 'calc';
  isOpen = true;

  const el = getModalElement();
  const currentSym = getActiveCurrencySymbol();
  if (!el.querySelector('.pos-calc-card') || lastRenderedCurrencySym !== currentSym) {
    renderCalculator();
  } else {
    updateCalculatorDisplay();
  }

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
  isDragging = false;
  if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;
  const el = getModalElement();
  if (el) el.style.display = 'none';
  window.removeEventListener('keydown', handleKeydown);
}

/**
 * Handle Keyboard Shortcuts
 */
function handleKeydown(e) {
  if (!isOpen || !e || typeof e.key !== 'string') return;

  if (e.key === 'Escape') {
    e.preventDefault();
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
    const opMap = { '+': '+', '-': '−', '*': '×', '/': '÷' };
    inputOperator(opMap[e.key]);
    return;
  }

  if (e.key === '=') {
    e.preventDefault();
    if (['+', '−', '×', '÷'].some(op => displayValue.includes(op))) {
      evaluateCalculation();
    } else {
      applyCustomTender();
    }
    return;
  }

  if (e.key === 'Enter') {
    const el = getModalElement();
    const active = document.activeElement;
    // If user navigated to a specific button inside the calculator with Tab/Arrow keys, activate that button
    if (active && el && el.contains(active) && active.tagName === 'BUTTON') {
      e.preventDefault();
      e.stopPropagation();
      active.click();
      return;
    }
    e.preventDefault();
    if (['+', '−', '×', '÷'].some(op => displayValue.includes(op))) {
      evaluateCalculation();
    } else {
      applyCustomTender();
    }
    return;
  }

  if (e.key === 'Backspace') {
    e.preventDefault();
    handleBackspace();
    return;
  }

  if (e.key.toLowerCase() === 'c' && !e.ctrlKey && !e.metaKey) {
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
    displayValue = val === '.' ? '0.' : (val === '00' ? '0' : val);
    updateCalculatorDisplay();
    return;
  }

  // Split on any operator to inspect the current trailing number segment
  const segments = displayValue.split(/[+\-−×÷]/);
  const lastSegment = segments[segments.length - 1] || '';

  if (val === '.') {
    // Prevent multiple decimals in the same number segment
    if (lastSegment.includes('.')) return;
    displayValue += '.';
  } else if (val === '00') {
    // '00' shortcut: only append if current segment already has digits and no decimal
    if (lastSegment === '' || lastSegment === '0') {
      // don't append — already zero or blank after operator
    } else if (!lastSegment.includes('.')) {
      displayValue += '00';
    }
  } else if (displayValue === '0' || displayValue === '' || displayValue === 'Error') {
    displayValue = val;
  } else if (lastSegment === '0') {
    // Replace a bare trailing '0' after an operator with the digit
    displayValue = displayValue.slice(0, -1) + val;
  } else {
    displayValue += val;
  }
  updateCalculatorDisplay();
}

function inputOperator(op) {
  // If we had a calculated change result, use tendered or display as base
  if (displayValue === 'Error' || displayValue === 'Infinity' || displayValue === '-Infinity') {
    displayValue = '0';
  }
  tenderedAmount = null;
  activeMode = 'calc';

  // Replace a trailing operator instead of doubling up
  const lastChar = displayValue.slice(-1);
  if (['+', '−', '×', '÷'].includes(lastChar)) {
    displayValue = displayValue.slice(0, -1) + op;
  } else {
    displayValue += op;
  }
  updateCalculatorDisplay();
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
  updateCalculatorDisplay();
}

function handleClear() {
  displayValue = '0';
  calcExpression = '';
  tenderedAmount = null;
  updateCalculatorDisplay();
}

function evaluateCalculation() {
  try {
    // Normalise display operators to JS-safe operators before eval
    const sanitized = displayValue
      .replace(/×/g, '*')
      .replace(/÷/g, '/')
      .replace(/−/g, '-');  // Unicode minus → ASCII hyphen
    // Only allow digits, operators, dots, parentheses and spaces
    if (!/^[0-9+\-*/.() ]+$/.test(sanitized)) {
      displayValue = 'Error';
      updateCalculatorDisplay();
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
  updateCalculatorDisplay();
}

function applyTenderPreset(amount) {
  tenderedAmount = amount;
  displayValue = String(amount);
  activeMode = 'change';
  updateCalculatorDisplay();
}

function applyCustomTender() {
  const parsed = parseFloat(displayValue);
  if (!isNaN(parsed) && parsed >= 0) {
    tenderedAmount = parsed;
    activeMode = 'change';
    updateCalculatorDisplay();
  }
}

function useOrderTotalAsBase() {
  tenderedAmount = null;
  displayValue = String(orderTotal);
  updateCalculatorDisplay();
}

/* ── UI Rendering & In-Place Display Updates ─────────────────────────────── */

function getPresetBills() {
  const sym = getActiveCurrencySymbol();
  if (sym === '₦') {
    return [
      { label: `${sym}50`, value: 50 },
      { label: `${sym}100`, value: 100 },
      { label: `${sym}200`, value: 200 },
      { label: `${sym}500`, value: 500 },
      { label: `${sym}1,000`, value: 1000 },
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

/**
 * Updates only the display text/values in-place without rebuilding the card DOM.
 * Completely eliminates any flicker or repaint jitter on keystroke/button clicks.
 */
function updateCalculatorDisplay() {
  const el = getModalElement();
  if (!el || !el.querySelector('.pos-calc-card')) {
    renderCalculator();
    return;
  }

  const changeDue = tenderedAmount !== null ? tenderedAmount - orderTotal : null;
  const isSufficient = changeDue !== null ? changeDue >= 0 : true;

  const orderTotalEl = el.querySelector('#pos-calc-order-total');
  if (orderTotalEl) orderTotalEl.textContent = formatCurrency(orderTotal);

  const exactBtnEl = el.querySelector('#pos-calc-exact-btn');
  if (exactBtnEl) exactBtnEl.textContent = `Exact Amount (${formatCurrency(orderTotal)})`;

  const computeLabelEl = el.querySelector('#pos-calc-compute-label');
  if (computeLabelEl) computeLabelEl.textContent = `Compute Change (${formatCurrency(orderTotal)})`;

  const topLeftEl = el.querySelector('#pos-calc-top-left');
  if (topLeftEl) {
    topLeftEl.textContent = tenderedAmount !== null
      ? `Tendered: ${formatCurrency(tenderedAmount)}`
      : 'Entry / Formula';
  }

  const topRightEl = el.querySelector('#pos-calc-top-right');
  if (topRightEl) {
    topRightEl.textContent = tenderedAmount !== null
      ? `Due: ${formatCurrency(orderTotal)}`
      : '';
  }

  const mainReadoutEl = el.querySelector('#pos-calc-main-readout');
  if (mainReadoutEl) {
    if (tenderedAmount !== null) {
      const statusColor = isSufficient ? '#4BDCA1' : '#FF6B35';
      const statusLabel = isSufficient ? 'Change to Return:' : 'Short by:';
      mainReadoutEl.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:flex-end;">
          <span style="font-size:11px; font-weight:700; text-transform:uppercase; color:${statusColor}; letter-spacing:0.04em;">
            ${statusLabel}
          </span>
          <span style="font-family:var(--font-mono); font-size:26px; font-weight:800; color:${statusColor}; line-height:1;">
            ${formatCurrency(Math.abs(changeDue))}
          </span>
        </div>
      `;
    } else {
      mainReadoutEl.innerHTML = `
        <div id="pos-calc-formula-val" style="font-family:var(--font-mono); font-size:26px; font-weight:700; color:#FFFFFF; word-break:break-all; line-height:1.1;"></div>
      `;
      const valNode = mainReadoutEl.querySelector('#pos-calc-formula-val');
      if (valNode) valNode.textContent = displayValue;
    }
  }
}

function renderCalculator() {
  const el = getModalElement();
  if (!el) return;

  lastRenderedCurrencySym = getActiveCurrencySymbol();
  const presets = getPresetBills();

  el.innerHTML = `
  <div class="pos-calc-card" style="background:#141414; border:1px solid var(--color-surface-container-high); border-radius:24px; width:380px; max-width:96vw; padding:20px; box-shadow:0 25px 60px rgba(0,0,0,0.8); display:flex; flex-direction:column; gap:14px; position:relative; overflow:hidden;">
    
    <!-- Header -->
    <div id="pos-calc-header" style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid rgba(255,255,255,0.08); padding-bottom:12px; cursor:grab; touch-action:none;">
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
        <button id="pos-calc-close-btn" type="button" class="btn-icon" style="width:32px; height:32px; border-radius:8px; background:rgba(255,255,255,0.05); color:var(--color-on-surface-variant); cursor:pointer; display:flex; align-items:center; justify-content:center;" title="Close (Esc)">
          <span class="material-symbols-outlined" style="font-size:18px;">close</span>
        </button>
      </div>
    </div>

    <!-- Order Total Banner & Quick Action -->
    <div style="background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.07); border-radius:14px; padding:10px 14px; display:flex; justify-content:space-between; align-items:center;">
      <div>
        <div class="text-label-md" style="color:var(--color-on-surface-variant); font-size:11px; text-transform:uppercase; letter-spacing:0.04em;">Order Total Due</div>
        <div id="pos-calc-order-total" style="font-family:var(--font-mono); font-size:16px; font-weight:700; color:#FFB703;">
          ${formatCurrency(orderTotal)}
        </div>
      </div>
      <button id="pos-calc-use-total-btn" type="button" class="btn btn-secondary btn-sm" style="font-size:11px; padding:5px 10px; border-radius:8px; background:rgba(255,183,3,0.12); color:#FFB703; border:1px solid rgba(255,183,3,0.3); font-weight:600;" title="Use active order total as base amount">
        Use Order Total
      </button>
    </div>

    <!-- Main High-Contrast Display Box -->
    <div style="background:#080808; border:1px solid rgba(255,255,255,0.1); border-radius:16px; padding:14px 16px; text-align:right; display:flex; flex-direction:column; justify-content:space-between; min-height:88px; box-shadow:inset 0 2px 6px rgba(0,0,0,0.6);">
      
      <!-- Top Row: Mode & Context Subtext -->
      <div style="display:flex; justify-content:space-between; align-items:center; font-size:11px;">
        <span id="pos-calc-top-left" style="font-weight:600; color:var(--color-on-surface-variant); text-transform:uppercase; letter-spacing:0.05em;">
          Entry / Formula
        </span>
        <span id="pos-calc-top-right" style="color:var(--color-on-surface-variant); font-family:var(--font-mono);"></span>
      </div>

      <!-- Main Result Readout -->
      <div id="pos-calc-main-readout" style="margin-top:4px;"></div>
    </div>

    <!-- Quick Tender Preset Chips -->
    <div style="display:flex; flex-direction:column; gap:6px;">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <span class="text-label-md text-on-surface-variant" style="font-size:10px; text-transform:uppercase; letter-spacing:0.06em; font-weight:600;">
          Quick Cash Tender
        </span>
        <button id="pos-calc-exact-btn" type="button" style="background:none; border:none; color:#FFB703; font-size:11px; font-weight:600; cursor:pointer; padding:2px 4px; border-radius:4px;" title="Tender exact order total">
          Exact Amount (${formatCurrency(orderTotal)})
        </button>
      </div>

      <div style="display:grid; grid-template-columns:repeat(5, 1fr); gap:6px;">
        ${presets.map(p => `
          <button type="button" class="pos-calc-preset-btn" data-val="${p.value}">
            ${p.label}
          </button>
        `).join('')}
      </div>
    </div>

    <!-- Calculator Keypad (4x5 Matrix) -->
    <div style="display:grid; grid-template-columns:repeat(4, 1fr); gap:8px;">
      <!-- Row 1: Clear, Clear Entry, Backspace, Divide -->
      <button type="button" class="pos-calc-key" data-key="C" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:14px; background:rgba(220,38,38,0.18); color:var(--color-error); border:1px solid rgba(220,38,38,0.3); cursor:pointer;">C</button>
      <button type="button" class="pos-calc-key" data-key="CE" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:14px; background:rgba(255,255,255,0.06); color:var(--color-on-surface-variant); border:1px solid rgba(255,255,255,0.08); cursor:pointer;">CE</button>
      <button type="button" class="pos-calc-key" data-key="BACKSPACE" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:14px; background:rgba(255,255,255,0.06); color:var(--color-on-surface-variant); border:1px solid rgba(255,255,255,0.08); cursor:pointer; display:flex; align-items:center; justify-content:center;">
        <span class="material-symbols-outlined" style="font-size:18px;">backspace</span>
      </button>
      <button type="button" class="pos-calc-key" data-key="÷" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">÷</button>

      <!-- Row 2: 7, 8, 9, Multiply -->
      <button type="button" class="pos-calc-key" data-key="7" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">7</button>
      <button type="button" class="pos-calc-key" data-key="8" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">8</button>
      <button type="button" class="pos-calc-key" data-key="9" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">9</button>
      <button type="button" class="pos-calc-key" data-key="×" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">×</button>

      <!-- Row 3: 4, 5, 6, Subtract -->
      <button type="button" class="pos-calc-key" data-key="4" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">4</button>
      <button type="button" class="pos-calc-key" data-key="5" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">5</button>
      <button type="button" class="pos-calc-key" data-key="6" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">6</button>
      <button type="button" class="pos-calc-key" data-key="−" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">−</button>

      <!-- Row 4: 1, 2, 3, Add -->
      <button type="button" class="pos-calc-key" data-key="1" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">1</button>
      <button type="button" class="pos-calc-key" data-key="2" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">2</button>
      <button type="button" class="pos-calc-key" data-key="3" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">3</button>
      <button type="button" class="pos-calc-key" data-key="+" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:16px; background:rgba(255,183,3,0.15); color:#FFB703; border:1px solid rgba(255,183,3,0.25); cursor:pointer;">+</button>

      <!-- Row 5: 0, 00, ., Equals / Compute Change -->
      <button type="button" class="pos-calc-key" data-key="0" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">0</button>
      <button type="button" class="pos-calc-key" data-key="00" style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">00</button>
      <button type="button" class="pos-calc-key" data-key="." style="padding:12px 0; border-radius:12px; font-weight:700; font-size:15px; background:rgba(255,255,255,0.06); color:#FFFFFF; border:1px solid rgba(255,255,255,0.08); cursor:pointer;">.</button>
      <button type="button" class="pos-calc-key" data-key="=" style="padding:12px 0; border-radius:12px; font-weight:800; font-size:18px; background:#FFB703; color:#141210; border:none; cursor:pointer; box-shadow:0 4px 12px rgba(255,183,3,0.35);">=</button>
    </div>

    <!-- Bottom Change Calculator Action Trigger -->
    <div style="display:flex; gap:8px; margin-top:2px;">
      <button id="pos-calc-calculate-change-btn" type="button" class="btn btn-primary btn-full" style="height:42px; font-size:13px; font-weight:700; background:rgba(75,220,161,0.18); color:#4BDCA1; border:1px solid rgba(75,220,161,0.35); border-radius:12px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
        <span class="material-symbols-outlined" style="font-size:18px;">price_check</span>
        <span id="pos-calc-compute-label">Compute Change (${formatCurrency(orderTotal)})</span>
      </button>
    </div>

  </div>`;

  bindModalEvents(el);
  bindDragEvents(el);
  updateCalculatorDisplay();
}

function bindModalEvents(el) {
  // Close buttons
  el.querySelector('#pos-calc-close-btn')?.addEventListener('click', closeChangeCalculator);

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
        updateCalculatorDisplay();
      } else if (key === 'BACKSPACE') {
        handleBackspace();
      } else if (['+', '−', '×', '÷'].includes(key)) {
        inputOperator(key);
      } else if (key === '=') {
        if (['+', '−', '×', '÷'].some(op => displayValue.includes(op))) {
          evaluateCalculation();
        } else {
          applyCustomTender();
        }
      } else {
        inputDigit(key);
      }
    });
  });

  // Bottom Compute Change Button
  el.querySelector('#pos-calc-calculate-change-btn')?.addEventListener('click', () => {
    if (['+', '−', '×', '÷'].some(op => displayValue.includes(op))) {
      evaluateCalculation();
      if (displayValue === 'Error') return;
    }
    applyCustomTender();
  });
}

function bindDragEvents(el) {
  const header = el.querySelector('#pos-calc-header');
  if (!header) return;

  el.style.touchAction = 'none';
  header.style.touchAction = 'none';

  // Prevent touch gestures inside the floating calculator from bubbling up to
  // document-level Pull-to-Refresh listeners.
  el.addEventListener('touchstart', (e) => {
    e.stopPropagation();
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    e.stopPropagation();
  }, { passive: false });

  const onPointerDown = (e) => {
    if (e.target.closest('button')) return;
    isDragging = true;
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = true;
    initialMouseX = e.clientX - dragX;
    initialMouseY = e.clientY - dragY;
    header.style.cursor = 'grabbing';
    try {
      header.setPointerCapture(e.pointerId);
    } catch (_) {}
  };

  const onPointerMove = (e) => {
    if (!isDragging) return;
    if (e.cancelable) e.preventDefault();
    dragX = e.clientX - initialMouseX;
    dragY = e.clientY - initialMouseY;
    el.style.transform = `translate(${dragX}px, ${dragY}px)`;
  };

  const onPointerUp = (e) => {
    isDragging = false;
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;
    header.style.cursor = 'grab';
    try {
      header.releasePointerCapture(e.pointerId);
    } catch (_) {}
  };

  header.addEventListener('pointerdown', onPointerDown);
  header.addEventListener('pointermove', onPointerMove);
  header.addEventListener('pointerup', onPointerUp);
  header.addEventListener('pointercancel', onPointerUp);
}
