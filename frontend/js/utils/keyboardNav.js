/**
 * App-wide keyboard navigation.
 *
 * Goal: the whole POS can be driven with Tab / Shift+Tab, the four arrow keys,
 * Enter and Space when no mouse or touchscreen is available.
 *
 * Scope and safety rules (this is deliberately conservative so nothing that
 * works today can regress):
 *
 *  - Modals / dialogs / the confirm popover already have their own complete
 *    keyboard handling in main.js. While any of them is open this module does
 *    nothing at all, so a key is never handled twice.
 *  - The login screen owns Enter, digits, Backspace and Escape for the PIN pad,
 *    so this module stays out of it.
 *  - Text entry (inputs, textareas, selects, contenteditable, sliders, media
 *    controls) keeps its native arrow / Enter behaviour. Tab leaves a field as
 *    usual.
 *  - A handler that already called preventDefault() wins.
 *  - Mouse / touch behaviour is untouched: the focus ring only appears after a
 *    keyboard key was used (html.kbd-nav) and disappears on the next pointer
 *    event.
 *
 * What it adds:
 *  1. Clickable <div>/<span>/<tr>… items (cursor:pointer) become focusable
 *     (tabindex=0, role=button) so Tab can reach them and Enter / Space can
 *     activate them. Native buttons / links / inputs are never altered.
 *  2. Arrow keys move focus spatially to the nearest focusable control in that
 *     direction (grids, lists, sidebar → content and back).
 *  3. If a re-render replaces the focused element, focus is put back on the same
 *     element (by id) or whatever now sits at the same spot, and it returns to
 *     the trigger after a modal closes.
 */

// Same container list main.js uses for its modal keyboard handling, plus the
// confirm popover, so the two never overlap.
const MODAL_SELECTOR = [
  '.modal-overlay', '.modal-backdrop', '.payment-processor-modal',
  '#pos-change-calculator-overlay', '#charges-preset-modal', '#printer-config-modal',
  '#rms-shift-closed-screen', '#wa-qr-modal', '#audit-detail-modal',
  '#kds-ticket-modal', '#kds-decision-modal', '#diag-confirm-modal',
  '#diag-danger-modal', '#staff-dropdown', '[role="dialog"]', '.dialog-overlay',
  '#rms-confirm-popover',
].join(', ');

const SCAN_ROOTS = '#top-header, #sidebar, #app-container, #bottom-nav';
const SCAN_TAGS = 'div, span, li, tr, td, article, section, p, img, svg, i, h1, h2, h3, h4, h5, h6';
const FOCUSABLE = [
  'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
  '[tabindex]', '[contenteditable=""]', '[contenteditable="true"]',
].join(', ');
const OWN_ARROW_ROLES = /^(slider|listbox|combobox|menu|menubar|tablist|radiogroup|grid|tree|spinbutton|textbox|searchbox)$/;
const ACTIVATABLE_ROLES = /^(button|option|menuitem|tab|link|checkbox|switch|radio|treeitem|row|gridcell)$/;

let kbdActive = false;
let dirty = true;
let lastScan = 0;
let lastFocus = null; // { el, id, cx, cy } – last keyboard-focused element outside modals
let restoreTimer = null;

/* ── helpers ──────────────────────────────────────────────────────────────── */

function isRendered(el) {
  if (!el || !el.isConnected) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return false;
  const s = getComputedStyle(el);
  return s.display !== 'none' && s.visibility !== 'hidden';
}

function isModalOpen() {
  const list = document.querySelectorAll(MODAL_SELECTOR);
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m.classList.contains('hidden')) continue;
    if (m.offsetHeight > 0 && m.offsetWidth > 0 && isRendered(m)) return true;
  }
  return false;
}

function isLoginActive() {
  const el = document.getElementById('screen-login');
  return !!(el && el.childElementCount > 0 && el.getClientRects().length > 0);
}

/** Elements that use arrows / Enter / Space for their own purposes. */
function isTextEntry(el) {
  if (!el || el.nodeType !== 1) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'AUDIO' || tag === 'VIDEO') return true;
  if (el.isContentEditable) return true;
  if (tag === 'INPUT') {
    const t = (el.type || 'text').toLowerCase();
    return !['checkbox', 'button', 'submit', 'reset', 'image', 'file', 'color'].includes(t);
  }
  const role = el.getAttribute && el.getAttribute('role');
  return !!(role && OWN_ARROW_ROLES.test(role));
}

function setKbdMode(on) {
  if (kbdActive === on) return;
  kbdActive = on;
  document.documentElement.classList.toggle('kbd-nav', on);
}

/* ── 1. make clickable non-native items focusable ─────────────────────────── */

function scan(force) {
  const now = Date.now();
  if (!force && !dirty && now - lastScan < 2000) return;
  dirty = false;
  lastScan = now;

  const vw = window.innerWidth;
  const vh = window.innerHeight;

  document.querySelectorAll(SCAN_ROOTS).forEach((root) => {
    root.querySelectorAll(SCAN_TAGS).forEach((el) => {
      if (el.hasAttribute('tabindex')) return;
      const s = getComputedStyle(el);
      if (s.cursor !== 'pointer' || s.pointerEvents === 'none') return;

      // Only the outermost pointer element: text/icons inside inherit the cursor.
      const parent = el.parentElement;
      if (parent && getComputedStyle(parent).cursor === 'pointer') return;

      if (el.closest('a[href], button, label, select, summary, [data-kbd-skip]')) return;
      if (el.closest(MODAL_SELECTOR)) return; // modals keep their own handling

      if (el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled')) return;
      if (/overlay|backdrop|scrim|mask/i.test((el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : ''))) return;

      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8 || s.display === 'none' || s.visibility === 'hidden') return;
      if (r.width >= vw * 0.85 && r.height >= vh * 0.85) return; // full-screen click-catcher

      el.setAttribute('tabindex', '0');
      if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
      el.setAttribute('data-kbd-auto', '1');
    });
  });
}

/* ── 2. spatial arrow navigation ──────────────────────────────────────────── */

function scrollParentOf(el) {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const s = getComputedStyle(p);
    if (/(auto|scroll)/.test(s.overflowY + s.overflowX) &&
        (p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1)) return p;
  }
  return null;
}

function collectCandidates(from) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const fromScroller = from ? scrollParentOf(from) : null;
  const out = [];

  document.querySelectorAll(FOCUSABLE).forEach((el) => {
    if (el === from) return;
    if (el.disabled || el.getAttribute('tabindex') === '-1') return;
    if (el.tagName === 'INPUT' && el.type === 'hidden') return;
    if (el.closest(MODAL_SELECTOR)) return;
    if (el.closest('[inert], [hidden], [aria-hidden="true"]')) return;
    if (!isRendered(el)) return;

    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const onScreen = cx >= 0 && cy >= 0 && cx <= vw && cy <= vh;

    const sameScroller = fromScroller && fromScroller.contains(el);
    if (!sameScroller) {
      // Must be visible and not covered by something else.
      if (!onScreen) return;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) return;
    }
    out.push({ el, r, cx, cy });
  });
  return out;
}

function pickNext(from, dir) {
  const fr = from.getBoundingClientRect();
  const fcx = fr.left + fr.width / 2;
  const fcy = fr.top + fr.height / 2;
  let best = null;
  let bestCost = Infinity;

  for (const c of collectCandidates(from)) {
    let main;
    let gap;
    let center;
    if (dir === 'ArrowRight' || dir === 'ArrowLeft') {
      main = dir === 'ArrowRight' ? c.cx - fcx : fcx - c.cx;
      gap = Math.max(0, Math.max(fr.top, c.r.top) - Math.min(fr.bottom, c.r.bottom));
      center = Math.abs(c.cy - fcy);
    } else {
      main = dir === 'ArrowDown' ? c.cy - fcy : fcy - c.cy;
      gap = Math.max(0, Math.max(fr.left, c.r.left) - Math.min(fr.right, c.r.right));
      center = Math.abs(c.cx - fcx);
    }
    if (main <= 2) continue; // not in that direction
    const cost = main + 4 * gap + 0.35 * center;
    if (cost < bestCost) {
      bestCost = cost;
      best = c.el;
    }
  }
  return best;
}

/** First thing to focus when an arrow key is pressed with nothing focused. */
function startTarget() {
  const screen = Array.from(document.querySelectorAll('#app-container .screen'))
    .find((s) => s.getClientRects().length > 0);
  const pool = collectCandidates(null);
  const inScreen = screen ? pool.filter((c) => screen.contains(c.el)) : [];
  const list = (inScreen.length ? inScreen : pool)
    .sort((a, b) => (a.r.top - b.r.top) || (a.r.left - b.r.left));
  return list.length ? list[0].el : null;
}

function focusEl(el) {
  try { el.focus({ preventScroll: true }); } catch (_) { el.focus(); }
  try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
  if (el.tagName === 'INPUT' && ['text', 'search', 'tel', 'url', 'email'].includes((el.type || 'text').toLowerCase())) {
    try { el.select(); } catch (_) {}
  }
}

/* ── 3. keep focus across re-renders / after modals ───────────────────────── */

function rememberFocus(el) {
  if (!el || el === document.body || el === document.documentElement) return;
  if (el.closest(MODAL_SELECTOR)) return; // remember the trigger, not the modal's contents
  const r = el.getBoundingClientRect();
  lastFocus = { el, id: el.id || '', cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
}

function restoreFocus() {
  if (!kbdActive || !lastFocus) return;
  const a = document.activeElement;
  if (a && a !== document.body && a !== document.documentElement) return; // focus is somewhere real
  if (isModalOpen() || isLoginActive()) return;

  let target = null;
  if (lastFocus.el.isConnected && isRendered(lastFocus.el)) {
    target = lastFocus.el;
  } else {
    scan(true);
    if (lastFocus.id) target = document.getElementById(lastFocus.id);
    if (!target) {
      const hit = document.elementFromPoint(lastFocus.cx, lastFocus.cy);
      target = hit && hit.closest(FOCUSABLE);
      if (target && (target.closest(MODAL_SELECTOR) || target.getAttribute('tabindex') === '-1' || target.disabled)) target = null;
    }
  }
  if (target && isRendered(target)) {
    try { target.focus({ preventScroll: true }); } catch (_) {}
    rememberFocus(target);
  }
}

/* ── wiring ───────────────────────────────────────────────────────────────── */

function init() {
  if (window.__rmsKeyboardNavReady) return;
  window.__rmsKeyboardNavReady = true;

  // Mouse / touch hands control back: hide the ring, stop restoring focus.
  ['mousedown', 'pointerdown', 'touchstart'].forEach((evt) => {
    document.addEventListener(evt, () => setKbdMode(false), { capture: true, passive: true });
  });

  document.addEventListener('focusin', (e) => {
    if (kbdActive) rememberFocus(e.target);
  }, true);

  // Capture phase: runs before the browser moves focus on Tab, so freshly
  // focusable items are already in the tab order.
  document.addEventListener('keydown', (e) => {
    if (!e || typeof e.key !== 'string') return;
    const k = e.key;
    const isArrow = k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight';
    if (k !== 'Tab' && !isArrow && k !== 'Enter' && k !== ' ') return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;

    const t = document.activeElement;
    if (k === 'Tab' || !isTextEntry(t)) setKbdMode(true);

    if (k === 'Tab' && !isModalOpen() && !isLoginActive()) scan();
  }, true);

  // Bubble phase: respects anything that already handled the key.
  document.addEventListener('keydown', (e) => {
    if (!e || typeof e.key !== 'string') return;
    if (e.defaultPrevented || e.isComposing) return;
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;

    const k = e.key;
    const isArrow = k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight';
    const isActivate = k === 'Enter' || k === ' ';
    if (!isArrow && !isActivate) return;
    if (isModalOpen() || isLoginActive()) return;

    const t = document.activeElement;
    const hasFocus = !!t && t !== document.body && t !== document.documentElement;

    if (isActivate) {
      if (!hasFocus || isTextEntry(t)) return;
      const tag = t.tagName;
      if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return; // native activation

      if (tag === 'INPUT') {
        // Enter toggles checkboxes / picks radios, like the modal handler does.
        const type = (t.type || '').toLowerCase();
        if (k === 'Enter' && (type === 'checkbox' || (type === 'radio' && !t.checked))) {
          e.preventDefault();
          if (!e.repeat) t.click();
        }
        return;
      }

      const role = (t.getAttribute('role') || '').toLowerCase();
      if (t.tabIndex >= 0 && (t.hasAttribute('data-kbd-auto') || ACTIVATABLE_ROLES.test(role))) {
        e.preventDefault();
        if (!e.repeat) t.click();
      }
      return;
    }

    // Arrow keys
    if (hasFocus && isTextEntry(t)) return;
    scan();

    let target = null;
    if (!hasFocus) {
      setKbdMode(true);
      target = startTarget();
    } else {
      target = pickNext(t, k);
    }
    if (target) {
      e.preventDefault();
      setKbdMode(true);
      focusEl(target);
    }
    // No target in that direction: leave the key alone so the page can scroll.
  });

  // Re-renders: mark new clickable items dirty and restore lost focus.
  const observer = new MutationObserver(() => {
    dirty = true;
    if (!kbdActive) return;
    clearTimeout(restoreTimer);
    restoreTimer = setTimeout(restoreFocus, 60);
  });
  const start = () => observer.observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'],
  });
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
}

init();

export { scan as scanForKeyboardTargets };
