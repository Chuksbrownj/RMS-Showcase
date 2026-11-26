/**
 * aiMenuAvailabilityModal.js — SuperAdmin Daily AI Menu Availability Manager
 * Renders cleanly in both Light & Dark mode with borderless tonal surfaces,
 * instant search, per-workspace tabs (Restaurant / Bar & Grill), and crisp switches.
 */
import { getAIMenuAvailability, setAIMenuItemAvailability, bulkSetAIMenuAvailability } from '../api.js';
import { formatCurrency } from '../formatCurrency.js';
import { showToast } from '../main.js';

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function ensureModalStyles() {
  if (document.getElementById('ai-menu-avail-modal-styles')) return;
  const style = document.createElement('style');
  style.id = 'ai-menu-avail-modal-styles';
  style.textContent = `
    #ai-menu-avail-modal-overlay {
      position: fixed;
      inset: 0;
      background: rgba(9, 13, 20, 0.62);
      backdrop-filter: blur(6px);
      z-index: 10050;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .ai-menu-modal-card {
      width: min(740px, 96vw);
      max-height: 88vh;
      border-radius: 20px;
      border: none;
      background: var(--color-surface, #1a1f29);
      color: var(--color-on-surface, #f1f5f9);
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: var(--shadow-modal, 0 24px 60px rgba(0,0,0,0.45));
    }
    .ai-menu-modal-head {
      padding: 18px 22px 14px;
      background: var(--color-surface-container-low, rgba(255,255,255,0.03));
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      border: none;
    }
    .ai-menu-modal-icon {
      width: 42px;
      height: 42px;
      border-radius: 12px;
      background: rgba(245, 158, 11, 0.14);
      color: var(--wa-amber, #f59e0b);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .ai-menu-modal-close {
      width: 36px;
      height: 36px;
      border-radius: 10px;
      border: none;
      background: var(--color-surface-container, rgba(148,163,184,0.12));
      color: var(--color-on-surface-variant, #94a3b8);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease;
    }
    .ai-menu-modal-close:hover {
      background: var(--color-surface-container-high, rgba(148,163,184,0.2));
      color: var(--color-on-surface, #f1f5f9);
    }
    .ai-menu-modal-controls {
      padding: 12px 22px;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      justify-content: space-between;
      background: var(--color-surface, #1a1f29);
    }
    .ai-menu-ws-tabs {
      display: inline-flex;
      gap: 4px;
      padding: 4px;
      border-radius: 12px;
      border: none;
      background: var(--color-surface-container, rgba(148,163,184,0.12));
    }
    .ai-menu-ws-tab {
      border: none;
      padding: 7px 14px;
      border-radius: 9px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: transparent;
      color: var(--color-on-surface-variant, #94a3b8);
      transition: background 0.15s ease, color 0.15s ease;
    }
    .ai-menu-ws-tab.is-active {
      background: var(--wa-accent, #00a884);
      color: var(--wa-on-accent, #111b21);
    }
    .ai-menu-ws-count {
      font-size: 10.5px;
      font-weight: 800;
      padding: 1px 7px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.16);
    }
    .ai-menu-ws-tab.is-active .ai-menu-ws-count {
      background: rgba(0, 0, 0, 0.18);
      color: inherit;
    }
    .ai-menu-search-wrap {
      flex: 1;
      min-width: 190px;
      display: flex;
      align-items: center;
      gap: 8px;
      background: var(--color-surface-container, rgba(148,163,184,0.12));
      border: none;
      border-radius: 11px;
      padding: 0 12px;
      height: 38px;
    }
    .ai-menu-search-wrap input {
      border: none;
      outline: none;
      background: transparent;
      color: var(--color-on-surface, #f1f5f9);
      font-size: 13px;
      width: 100%;
    }
    .ai-menu-search-wrap input::placeholder {
      color: var(--color-on-surface-variant, #94a3b8);
    }
    .ai-menu-bulk-row {
      padding: 4px 22px 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .ai-menu-btn-tonal {
      border: none;
      border-radius: 9px;
      padding: 7px 12px;
      font-size: 11.5px;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: filter 0.15s ease, transform 0.1s ease;
    }
    .ai-menu-btn-tonal:hover { filter: brightness(1.06); }
    .ai-menu-btn-tonal:active { transform: scale(0.98); }
    .ai-menu-btn-on {
      background: rgba(16, 185, 129, 0.14);
      color: var(--wa-green-text, #15803d);
    }
    .ai-menu-btn-off {
      background: rgba(239, 68, 68, 0.12);
      color: var(--wa-red-text, #b91c1c);
    }
    .ai-menu-list-body {
      flex: 1;
      min-height: 220px;
      overflow-y: auto;
      padding: 6px 22px 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .ai-menu-cat-label {
      font-size: 11px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--wa-amber, #b45309);
      margin-bottom: 6px;
      padding-left: 2px;
    }
    .ai-menu-cat-items {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ai-menu-item-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 14px;
      border-radius: 12px;
      border: none;
      background: var(--color-surface-container-low, rgba(148,163,184,0.08));
      cursor: pointer;
      transition: background 0.15s ease;
    }
    .ai-menu-item-row:hover {
      background: var(--color-surface-container, rgba(148,163,184,0.14));
    }
    .ai-menu-item-row.is-off {
      opacity: 0.68;
    }
    .ai-menu-item-name {
      font-weight: 700;
      font-size: 13.5px;
      color: var(--color-on-surface, #f1f5f9);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ai-menu-item-meta {
      font-size: 11.5px;
      color: var(--color-on-surface-variant, #94a3b8);
      margin-top: 2px;
    }
    .ai-menu-switch-track {
      position: relative;
      display: inline-block;
      width: 44px;
      height: 24px;
      flex-shrink: 0;
    }
    .ai-menu-switch-track input {
      opacity: 0;
      width: 0;
      height: 0;
      position: absolute;
    }
    .ai-menu-switch-slider {
      position: absolute;
      inset: 0;
      border-radius: 999px;
      background: rgba(100, 116, 139, 0.42);
      transition: background 0.18s ease;
    }
    .ai-menu-switch-slider::before {
      content: "";
      position: absolute;
      width: 18px;
      height: 18px;
      left: 3px;
      top: 3px;
      border-radius: 50%;
      background: #ffffff;
      box-shadow: 0 1px 3px rgba(0,0,0,0.25);
      transition: transform 0.18s ease;
    }
    .ai-menu-switch-track input:checked + .ai-menu-switch-slider {
      background: var(--wa-accent, #00a884);
    }
    .ai-menu-switch-track input:checked + .ai-menu-switch-slider::before {
      transform: translateX(20px);
    }
    .ai-menu-modal-foot {
      padding: 12px 22px;
      background: var(--color-surface-container-low, rgba(255,255,255,0.03));
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      border: none;
    }
  `;
  document.head.appendChild(style);
}

export function openAIMenuAvailabilityModal(initialWorkspace = 'RESTAURANT') {
  ensureModalStyles();
  const existing = document.getElementById('ai-menu-avail-modal-overlay');
  if (existing) existing.remove();

  let activeWs = initialWorkspace === 'BAR_GRILL' ? 'BAR_GRILL' : 'RESTAURANT';
  let searchQuery = '';
  let allItems = [];
  let loading = true;

  const overlay = document.createElement('div');
  overlay.id = 'ai-menu-avail-modal-overlay';
  overlay.innerHTML = `
    <div class="ai-menu-modal-card" role="dialog" aria-modal="true" aria-label="AI Served Menu Today">
      <div class="ai-menu-modal-head">
        <div style="display:flex; align-items:center; gap:12px; min-width:0;">
          <div class="ai-menu-modal-icon">
            <span class="material-symbols-outlined" style="font-size:22px;">restaurant_menu</span>
          </div>
          <div style="min-width:0;">
            <h2 style="margin:0; font-size:16px; font-weight:800; color:var(--color-on-surface);">AI Served Menu Today</h2>
            <div style="font-size:12px; color:var(--color-on-surface-variant); margin-top:2px;">Toggle dishes &amp; drinks the WhatsApp AI offers customers today</div>
          </div>
        </div>
        <button type="button" id="ai-menu-avail-close" class="ai-menu-modal-close" title="Close" aria-label="Close">
          <span class="material-symbols-outlined" style="font-size:20px;">close</span>
        </button>
      </div>

      <div class="ai-menu-modal-controls">
        <div class="ai-menu-ws-tabs">
          <button type="button" class="ai-menu-ws-tab ${activeWs === 'RESTAURANT' ? 'is-active' : ''}" data-ws="RESTAURANT">
            <span>🍽️ Restaurant</span>
            <span id="ai-menu-cnt-rest" class="ai-menu-ws-count">0/0</span>
          </button>
          <button type="button" class="ai-menu-ws-tab ${activeWs === 'BAR_GRILL' ? 'is-active' : ''}" data-ws="BAR_GRILL">
            <span>🍸 Bar &amp; Grill</span>
            <span id="ai-menu-cnt-bar" class="ai-menu-ws-count">0/0</span>
          </button>
        </div>
        <div class="ai-menu-search-wrap">
          <span class="material-symbols-outlined" style="font-size:18px; color:var(--color-on-surface-variant);">search</span>
          <input id="ai-menu-avail-search" type="text" placeholder="Search dish or drink..." />
        </div>
      </div>

      <div class="ai-menu-bulk-row">
        <div id="ai-menu-avail-summary" style="font-size:12px; font-weight:600; color:var(--color-on-surface-variant);">Loading items...</div>
        <div style="display:flex; gap:8px;">
          <button type="button" id="ai-menu-bulk-on" class="ai-menu-btn-tonal ai-menu-btn-on">Enable All Shown</button>
          <button type="button" id="ai-menu-bulk-off" class="ai-menu-btn-tonal ai-menu-btn-off">Turn All Off</button>
        </div>
      </div>

      <div id="ai-menu-avail-list" class="ai-menu-list-body">
        <div style="display:flex; justify-content:center; padding:40px 0;"><div class="spinner"></div></div>
      </div>

      <div class="ai-menu-modal-foot">
        <span style="font-size:11.5px; color:var(--color-on-surface-variant);">Turned-off items stay in POS, hidden only from AI orders.</span>
        <button type="button" id="ai-menu-avail-done" class="btn btn-primary btn-sm" style="height:36px; padding:0 20px; border:none; border-radius:10px; font-weight:700;">Done</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    overlay.remove();
  };
  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKeyDown);
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) close();
  });
  overlay.querySelector('#ai-menu-avail-close').addEventListener('click', close);
  overlay.querySelector('#ai-menu-avail-done').addEventListener('click', close);

  function filteredItemsForTab(ws) {
    const q = searchQuery.trim().toLowerCase();
    return allItems.filter(it => {
      const itWs = String(it.workspace_id || '').toUpperCase() === 'BAR_GRILL' ? 'BAR_GRILL' : 'RESTAURANT';
      if (itWs !== ws) return false;
      if (!q) return true;
      return String(it.name || '').toLowerCase().includes(q)
        || String(it.category || '').toLowerCase().includes(q)
        || String(it.menu_segment || it.segment || '').toLowerCase().includes(q);
    });
  }

  function updateTabCounts() {
    const rest = allItems.filter(i => String(i.workspace_id || '').toUpperCase() !== 'BAR_GRILL');
    const bar = allItems.filter(i => String(i.workspace_id || '').toUpperCase() === 'BAR_GRILL');
    const restOn = rest.filter(i => i.ai_available !== false).length;
    const barOn = bar.filter(i => i.ai_available !== false).length;
    const rEl = overlay.querySelector('#ai-menu-cnt-rest');
    const bEl = overlay.querySelector('#ai-menu-cnt-bar');
    if (rEl) rEl.textContent = `${restOn}/${rest.length}`;
    if (bEl) bEl.textContent = `${barOn}/${bar.length}`;

    overlay.querySelectorAll('.ai-menu-ws-tab').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.ws === activeWs);
    });
  }

  function renderList() {
    updateTabCounts();
    const listEl = overlay.querySelector('#ai-menu-avail-list');
    const summaryEl = overlay.querySelector('#ai-menu-avail-summary');
    if (loading) {
      listEl.innerHTML = `<div style="display:flex; justify-content:center; padding:40px 0;"><div class="spinner"></div></div>`;
      return;
    }

    const items = filteredItemsForTab(activeWs);
    const availableCount = items.filter(i => i.ai_available !== false).length;
    if (summaryEl) {
      summaryEl.textContent = `${availableCount} of ${items.length} shown items available for AI orders`;
    }

    if (items.length === 0) {
      listEl.innerHTML = `
        <div style="text-align:center; padding:36px 16px; color:var(--color-on-surface-variant); font-size:13px;">
          <span class="material-symbols-outlined" style="font-size:34px; opacity:0.45; display:block; margin-bottom:6px;">search_off</span>
          No sellable items found in ${activeWs === 'BAR_GRILL' ? 'Bar & Grill' : 'Restaurant'}.
        </div>
      `;
      return;
    }

    const groups = new Map();
    for (const it of items) {
      const cat = String(it.menu_segment || it.category || 'Menu Items').trim() || 'Menu Items';
      if (!groups.has(cat)) groups.set(cat, []);
      groups.get(cat).push(it);
    }

    let html = '';
    for (const [cat, groupItems] of groups.entries()) {
      html += `<div>`;
      html += `<div class="ai-menu-cat-label">${escapeHtml(cat)}</div>`;
      html += `<div class="ai-menu-cat-items">`;
      for (const it of groupItems) {
        const checked = it.ai_available !== false;
        const inStock = Number(it.stock || 0) > 0;
        const stockLabel = inStock ? `Stock: ${Math.floor(Number(it.stock || 0))}` : 'Out of stock';
        const statusColor = checked ? 'var(--wa-green-text, #15803d)' : 'var(--wa-red-text, #b91c1c)';
        html += `
          <label class="ai-menu-item-row ${checked ? '' : 'is-off'}" data-row-id="${escapeHtml(it.item_id)}">
            <div style="min-width:0; flex:1;">
              <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                <span class="ai-menu-item-name">${escapeHtml(it.name)}</span>
                <span style="font-size:10.5px; font-weight:800; color:${statusColor}; background:${checked ? 'rgba(16,185,129,0.12)' : 'rgba(239,68,68,0.10)'}; padding:2px 8px; border-radius:999px; flex-shrink:0;">
                  ${checked ? 'On AI' : 'Hidden'}
                </span>
              </div>
              <div class="ai-menu-item-meta">${formatCurrency(Number(it.price || 0))} · ${escapeHtml(stockLabel)}</div>
            </div>
            <span class="ai-menu-switch-track">
              <input type="checkbox" class="ai-menu-avail-checkbox" data-id="${escapeHtml(it.item_id)}" ${checked ? 'checked' : ''} />
              <span class="ai-menu-switch-slider"></span>
            </span>
          </label>
        `;
      }
      html += `</div></div>`;
    }
    listEl.innerHTML = html;

    listEl.querySelectorAll('.ai-menu-avail-checkbox').forEach(cb => {
      cb.addEventListener('change', async () => {
        const id = String(cb.dataset.id || '').trim();
        if (!id) {
          cb.checked = !cb.checked;
          showToast('Missing item ID — cannot update AI menu', 'error');
          return;
        }
        const nextVal = !!cb.checked;
        const itemObj = allItems.find(x => x.item_id === id);
        if (itemObj) itemObj.ai_available = nextVal;
        renderList();
        try {
          await setAIMenuItemAvailability(id, nextVal);
          window.dispatchEvent(new CustomEvent('rms:ai-menu-availability-changed', { detail: { item_id: id, available: nextVal } }));
        } catch (err) {
          if (itemObj) itemObj.ai_available = !nextVal;
          renderList();
          showToast(err?.message || 'Failed to update item availability', 'error');
        }
      });
    });
  }

  overlay.querySelectorAll('.ai-menu-ws-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      activeWs = btn.dataset.ws === 'BAR_GRILL' ? 'BAR_GRILL' : 'RESTAURANT';
      renderList();
    });
  });

  overlay.querySelector('#ai-menu-avail-search').addEventListener('input', (ev) => {
    searchQuery = ev.target.value || '';
    renderList();
  });

  const handleBulk = async (available) => {
    const shown = filteredItemsForTab(activeWs);
    if (shown.length === 0) return;
    const ids = shown.map(i => i.item_id).filter(Boolean);
    if (ids.length === 0) return;
    const prevStates = new Map(shown.map(i => [i.item_id, i.ai_available !== false]));
    shown.forEach(i => { i.ai_available = available; });
    renderList();
    try {
      await bulkSetAIMenuAvailability({ item_ids: ids, workspace: activeWs, available });
      showToast(`${shown.length} items turned ${available ? 'on' : 'off'} for AI ordering`, 'success');
      window.dispatchEvent(new CustomEvent('rms:ai-menu-availability-changed', { detail: { workspace_id: activeWs, available } }));
    } catch (err) {
      shown.forEach(i => { i.ai_available = prevStates.get(i.item_id); });
      renderList();
      showToast(err?.message || 'Bulk update failed', 'error');
    }
  };

  overlay.querySelector('#ai-menu-bulk-on').addEventListener('click', () => handleBulk(true));
  overlay.querySelector('#ai-menu-bulk-off').addEventListener('click', () => handleBulk(false));

  (async () => {
    try {
      const data = await getAIMenuAvailability('');
      const raw = Array.isArray(data?.items) ? data.items : [];
      allItems = raw.map(it => {
        const id = String(it.id || it.item_id || '').trim();
        const price = it.selling_price_cents !== undefined && it.selling_price_cents !== null
          ? Number(it.selling_price_cents) / 100
          : Number(it.price || 0);
        const stock = Number(it.quantity ?? it.stock ?? 0);
        const seg = String(it.segment || it.menu_segment || it.category || 'Menu Items').trim() || 'Menu Items';
        return {
          ...it,
          id,
          item_id: id,
          price: Number.isFinite(price) ? price : 0,
          stock: Number.isFinite(stock) ? stock : 0,
          menu_segment: seg,
          segment: seg,
        };
      }).filter(it => Boolean(it.item_id));
    } catch (err) {
      showToast(err?.message || 'Failed to load AI menu availability', 'error');
      allItems = [];
    } finally {
      loading = false;
      renderList();
    }
  })();
}
