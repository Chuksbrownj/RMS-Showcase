/**
 * utils/confirm.js — Custom in-app confirm popover
 *
 * Replaces the browser's native confirm() dialog with a sleek,
 * anchor-positioned popover that:
 *  - Appears next to the element that triggered it
 *  - Adapts to light/dark mode via CSS variables
 *  - Has no backdrop/blur — stays non-blocking
 *  - Returns a Promise<boolean> so it can be awaited like confirm()
 *
 * Usage:
 *   const ok = await showConfirm('Delete this item?', triggerElement);
 *   if (ok) { ... }
 *
 *  Optional 3rd arg: { danger: true } — makes the confirm button red.
 */

const POPOVER_ID = 'rms-confirm-popover';

function injectStyles() {
  if (document.getElementById('rms-confirm-styles')) return;
  const style = document.createElement('style');
  style.id = 'rms-confirm-styles';
  style.textContent = `
    #${POPOVER_ID} {
      position: fixed;
      z-index: 99999;
      background: var(--color-surface-container-high, #2a2a2a);
      border: 1px solid var(--color-outline-variant, rgba(255,255,255,0.12));
      border-radius: 12px;
      padding: 14px 16px;
      min-width: 220px;
      max-width: 320px;
      box-shadow: 0 8px 32px rgba(0,0,0,0.35), 0 2px 8px rgba(0,0,0,0.2);
      font-family: var(--font-body, 'Inter', sans-serif);
      animation: rms-confirm-in 0.15s cubic-bezier(0.34,1.56,0.64,1) both;
      transform-origin: top left;
    }
    @keyframes rms-confirm-in {
      from { opacity:0; transform: scale(0.88); }
      to   { opacity:1; transform: scale(1); }
    }
    #${POPOVER_ID} .rms-confirm-msg {
      font-size: 13px;
      font-weight: 500;
      color: var(--color-on-surface, #e0e0e0);
      line-height: 1.5;
      margin-bottom: 12px;
      white-space: pre-line;
      word-break: break-word;
    }
    #${POPOVER_ID} .rms-confirm-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    #${POPOVER_ID} .rms-confirm-btn {
      height: 32px;
      padding: 0 14px;
      border-radius: 8px;
      border: none;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      transition: opacity 0.12s, transform 0.1s;
      letter-spacing: 0.02em;
    }
    #${POPOVER_ID} .rms-confirm-btn:hover { opacity: 0.85; transform: translateY(-1px); }
    #${POPOVER_ID} .rms-confirm-btn:focus-visible { outline: 2px solid #FFB703; outline-offset: 2px; }
    #${POPOVER_ID} .rms-confirm-btn:active { transform: translateY(0); }
    #${POPOVER_ID} .rms-confirm-cancel {
      background: var(--color-surface-container, rgba(255,255,255,0.08));
      color: var(--color-on-surface-variant, #aaa);
      border: 1px solid var(--color-outline-variant, rgba(255,255,255,0.1));
    }
    #${POPOVER_ID} .rms-confirm-ok {
      background: var(--color-primary, #00a884);
      color: #111b21;
    }
    #${POPOVER_ID} .rms-confirm-ok.danger {
      background: var(--color-error, #ef4444);
      color: #fff;
    }
    body.light-theme #${POPOVER_ID},
    [data-theme="light"] #${POPOVER_ID},
    html.light #${POPOVER_ID} {
      background: #ffffff !important;
      border-color: rgba(0,0,0,0.15) !important;
      box-shadow: 0 8px 32px rgba(0,0,0,0.18), 0 2px 8px rgba(0,0,0,0.08) !important;
    }
    body.light-theme #${POPOVER_ID} .rms-confirm-msg,
    [data-theme="light"] #${POPOVER_ID} .rms-confirm-msg,
    html.light #${POPOVER_ID} .rms-confirm-msg {
      color: #111b21 !important;
    }
    body.light-theme #${POPOVER_ID} .rms-confirm-cancel,
    [data-theme="light"] #${POPOVER_ID} .rms-confirm-cancel,
    html.light #${POPOVER_ID} .rms-confirm-cancel {
      background: #f0f2f5 !important;
      color: #54656f !important;
      border-color: rgba(0,0,0,0.15) !important;
    }
    body.light-theme #${POPOVER_ID} .rms-confirm-ok,
    [data-theme="light"] #${POPOVER_ID} .rms-confirm-ok,
    html.light #${POPOVER_ID} .rms-confirm-ok {
      background: #00a884 !important;
      color: #ffffff !important;
    }
    body.dark-theme #${POPOVER_ID},
    [data-theme="dark"] #${POPOVER_ID},
    html.dark #${POPOVER_ID} {
      background: #202c33 !important;
      border-color: rgba(255,255,255,0.14) !important;
      box-shadow: 0 8px 32px rgba(0,0,0,0.45), 0 2px 8px rgba(0,0,0,0.25) !important;
    }
    body.dark-theme #${POPOVER_ID} .rms-confirm-msg,
    [data-theme="dark"] #${POPOVER_ID} .rms-confirm-msg,
    html.dark #${POPOVER_ID} .rms-confirm-msg {
      color: #e9edef !important;
    }
    body.dark-theme #${POPOVER_ID} .rms-confirm-cancel,
    [data-theme="dark"] #${POPOVER_ID} .rms-confirm-cancel,
    html.dark #${POPOVER_ID} .rms-confirm-cancel {
      background: rgba(255,255,255,0.08) !important;
      color: #8696a0 !important;
      border-color: rgba(255,255,255,0.12) !important;
    }
    body.dark-theme #${POPOVER_ID} .rms-confirm-ok,
    [data-theme="dark"] #${POPOVER_ID} .rms-confirm-ok,
    html.dark #${POPOVER_ID} .rms-confirm-ok {
      background: #00a884 !important;
      color: #111b21 !important;
    }
  `;
  document.head.appendChild(style);
}

function removePopover() {
  document.getElementById(POPOVER_ID)?.remove();
}

/**
 * @param {string} message
 * @param {HTMLElement|Event|null} anchor  — the button/element to anchor near, or a click Event
 * @param {{ danger?: boolean, okLabel?: string, cancelLabel?: string }} [opts]
 * @returns {Promise<boolean>}
 */
export function showConfirm(message, anchor, opts = {}) {
  injectStyles();
  removePopover(); // dismiss any existing one

  return new Promise(resolve => {
    const popover = document.createElement('div');
    popover.id = POPOVER_ID;
    popover.setAttribute('role', 'alertdialog');
    popover.setAttribute('aria-modal', 'false');
    popover.innerHTML = `
      <div class="rms-confirm-msg">${message}</div>
      <div class="rms-confirm-actions">
        <button class="rms-confirm-btn rms-confirm-cancel">${opts.cancelLabel || 'Cancel'}</button>
        <button class="rms-confirm-btn rms-confirm-ok${opts.danger ? ' danger' : ''}">${opts.okLabel || 'Confirm'}</button>
      </div>
    `;
    document.body.appendChild(popover);

    // Position near the anchor element
    const GAP = 6;
    const rect = popover.getBoundingClientRect();
    const pw = rect.width  || popover.offsetWidth  || 280;
    const ph = rect.height || popover.offsetHeight || 90;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let anchorEl = null;
    if (anchor instanceof Event) anchorEl = anchor.currentTarget || anchor.target;
    else if (anchor instanceof HTMLElement) anchorEl = anchor;

    let top, left;
    if (anchorEl) {
      const r = anchorEl.getBoundingClientRect();
      const opensBelow = (r.bottom + GAP + ph <= vh);
      if (opensBelow) {
        top = r.bottom + GAP;
      } else {
        top = Math.max(8, r.top - ph - GAP);
      }

      // If the anchor is on the right half of the screen, align the right edge
      // of the popover with the right edge of the anchor. The primary action button
      // is on the right of the popover, so it lands right by the cursor for zero travel.
      const anchorCenterX = r.left + r.width / 2;
      const isRightAligned = anchorCenterX > vw / 2;

      if (isRightAligned) {
        left = r.right - pw;
        left = Math.min(left, vw - pw - 8);
        left = Math.max(8, left);
        popover.style.transformOrigin = opensBelow ? 'top right' : 'bottom right';
      } else {
        left = Math.min(r.left, vw - pw - 8);
        left = Math.max(8, left);
        popover.style.transformOrigin = opensBelow ? 'top left' : 'bottom left';
      }
    } else {
      // Fallback: center of screen
      top  = Math.max(8, (vh - ph) / 2);
      left = Math.max(8, (vw - pw) / 2);
      popover.style.transformOrigin = 'center center';
    }

    popover.style.top  = `${top}px`;
    popover.style.left = `${left}px`;

    let onKey = null;
    const finish = (result) => {
      removePopover();
      offClick();
      if (onKey) document.removeEventListener('keydown', onKey);
      resolve(result);
    };

    popover.querySelector('.rms-confirm-ok').addEventListener('click', () => finish(true));
    popover.querySelector('.rms-confirm-cancel').addEventListener('click', () => finish(false));

    // Click-outside to cancel
    const onClickOutside = (e) => {
      if (!popover.contains(e.target)) finish(false);
    };
    setTimeout(() => document.addEventListener('click', onClickOutside), 0);
    const offClick = () => document.removeEventListener('click', onClickOutside);

    // Direction keys (ArrowLeft, ArrowRight, ArrowUp, ArrowDown), Tab, Enter, and Escape
    const okBtn = popover.querySelector('.rms-confirm-ok');
    const cancelBtn = popover.querySelector('.rms-confirm-cancel');
    onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        if (document.activeElement === cancelBtn) {
          okBtn?.focus();
        } else {
          cancelBtn?.focus();
        }
        return;
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        cancelBtn?.focus();
        return;
      }
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
        e.preventDefault();
        okBtn?.focus();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (document.activeElement === cancelBtn) {
          finish(false);
        } else {
          finish(true);
        }
      }
    };
    document.addEventListener('keydown', onKey);

    // Focus the OK button
    okBtn.focus();
  });
}
