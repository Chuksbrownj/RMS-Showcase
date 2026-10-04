import { aiStore } from '../aiStore.js';
import { api } from '../api.js';

let container = null;
let currentPhone = null;
let refreshInterval = null;
let waStateInterval = null;

export async function mountAiAssistant(el) {
  container = el;
  el.innerHTML = `
    <div class="screen-header" style="display: flex; justify-content: space-between; align-items: center; width: 100%;">
      <h1 class="text-heading-lg">AI Assistant</h1>
      <div style="display: flex; gap: 8px; align-items: center;">
        <span id="wa-connection-pill" class="text-body-sm" style="display: none;"></span>
        <button id="btn-disconnect-wa" class="btn btn-ghost" style="display: none; color:#E63946;">
          <span class="material-symbols-outlined">link_off</span> Disconnect
        </button>
        <button id="btn-reconnect-wa" class="btn btn-secondary">
          <span class="material-symbols-outlined">qr_code_scanner</span> Reconnect WhatsApp
        </button>
      </div>
    </div>

    <!-- QR Code Modal (Hidden by default) -->
    <div id="wa-qr-modal" style="display: none; position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,0.5); z-index: 1000; align-items: center; justify-content: center;">
      <div style="background: var(--color-surface); padding: 24px; border-radius: 12px; text-align: center; max-width: 400px; width: 100%;">
        <h2 class="text-heading-md" style="margin-bottom: 16px;">WhatsApp Login</h2>
        <div id="wa-qr-container" style="min-height: 250px; display: flex; align-items: center; justify-content: center;">
           <div class="spinner"></div>
        </div>
        <p id="wa-qr-status" style="margin-top: 16px; color: var(--color-on-surface-variant);"></p>
        <button id="btn-close-wa-modal" class="btn btn-primary" style="margin-top: 16px; width: 100%;">Close</button>
      </div>
    </div>

    <div style="display: flex; gap: 24px; padding: 24px; height: calc(100vh - 100px); box-sizing: border-box;">
      <div style="flex: 1; background: var(--color-surface); border-radius: 12px; border: 1px solid var(--color-surface-container-high); display: flex; flex-direction: column; overflow: hidden;">
        <div style="padding: 16px; border-bottom: 1px solid var(--color-surface-container-high); background: var(--color-surface-container-low);">
          <h2 class="text-heading-md">Conversations</h2>
        </div>
        <div id="ai-conversation-list" style="flex: 1; overflow-y: auto;">
          <!-- Loaded dynamically -->
        </div>
      </div>
      <div style="flex: 2; background: var(--color-surface); border-radius: 12px; border: 1px solid var(--color-surface-container-high); display: flex; flex-direction: column; overflow: hidden;">
        <div id="ai-conversation-header" style="padding: 16px; border-bottom: 1px solid var(--color-surface-container-high); background: var(--color-surface-container-low); display: flex; justify-content: space-between; align-items: center;">
          <h2 class="text-heading-md">Select a conversation</h2>
          <div id="ai-handling-controls" style="display: none; gap: 8px;">
            <button id="btn-takeover" class="btn btn-secondary">Take Over (Staff Handling)</button>
            <button id="btn-return-ai" class="btn btn-primary">Return to AI</button>
          </div>
        </div>
        <div id="ai-message-list" style="flex: 1; overflow-y: auto; padding: 4px; display: flex; flex-direction: column; gap: 1px;">
          <!-- Messages -->
        </div>
        <div id="ai-message-input-area" style="padding: 16px; border-top: 1px solid var(--color-surface-container-high); display: none; gap: 8px;">
          <input type="text" id="ai-message-input" class="input" placeholder="Type message to customer..." style="flex: 1;" />
          <button id="btn-send-message" class="btn btn-primary">Send</button>
        </div>
      </div>
    </div>
  `;

  document.getElementById('btn-takeover').addEventListener('click', async () => {
    if (!currentPhone) return;
    await aiStore.setHandlingState(currentPhone, 'STAFF_HANDLING');
    await loadConversation(currentPhone);
    loadConversations();
  });

  document.getElementById('btn-return-ai').addEventListener('click', async () => {
    if (!currentPhone) return;
    await aiStore.setHandlingState(currentPhone, 'AI_HANDLING');
    await loadConversation(currentPhone);
    loadConversations();
  });

  document.getElementById('btn-send-message').addEventListener('click', async () => {
    if (!currentPhone) return;
    const input = document.getElementById('ai-message-input');
    const text = input.value.trim();
    if (!text) return;

    try {
      await aiStore.sendMessage(currentPhone, text);
      input.value = '';
      setTimeout(() => loadConversation(currentPhone), 500);
    } catch (err) {
      console.error(err);
      alert('Failed to send message');
    }
  });

  // ---- QR / WhatsApp connection modal ----
  let qrPollInterval = null;
  let qrRetryCount = 0;
  const qrModal = document.getElementById('wa-qr-modal');

  document.getElementById('btn-reconnect-wa').addEventListener('click', async () => {
    qrModal.style.display = 'flex';
    qrRetryCount = 0;

    const qrContainer = document.getElementById('wa-qr-container');
    const qrStatusText = document.getElementById('wa-qr-status');
    qrContainer.innerHTML = '<div class="spinner"></div>';
    qrStatusText.textContent = 'Starting session...';

    // Stop any existing poll first
    if (qrPollInterval) { clearInterval(qrPollInterval); qrPollInterval = null; }

    // Call /start exactly ONCE when the button is clicked.
    // The bridge handles "already open" gracefully (returns {status:"connected"}).
    try {
      await api.post('/ai/sessions/default_restaurant_line/start');
    } catch (_) {
      // Bridge may not be reachable yet — poller will surface the error.
    }

    // Start polling — the poller ONLY reads state, it NEVER calls /start again.
    qrPollInterval = setInterval(pollQrCode, 3000);
    pollQrCode();
  });

  document.getElementById('btn-close-wa-modal').addEventListener('click', () => {
    qrModal.style.display = 'none';
    if (qrPollInterval) { clearInterval(qrPollInterval); qrPollInterval = null; }
  });

  // ---- Manual disconnect (e.g. the restaurant changed WhatsApp number) ----
  const disconnectBtn = document.getElementById('btn-disconnect-wa');
  disconnectBtn.addEventListener('click', async () => {
    const status = await aiStore.getSessionStatus();
    const phone = status && status.phoneNumber ? status.phoneNumber : 'the current number';
    const confirmed = window.confirm(
      `Disconnect WhatsApp number ${phone}?\n\n` +
      'The AI assistant will stop replying to customers, and this device will be ' +
      'unlinked from WhatsApp.\n\n' +
      'Connect WhatsApp again to pair a different number (for example after a ' +
      'number change) — you will get a fresh QR code to scan.'
    );
    if (!confirmed) return;

    const originalLabel = disconnectBtn.innerHTML;
    disconnectBtn.disabled = true;
    disconnectBtn.textContent = 'Disconnecting...';
    try {
      const res = await aiStore.disconnectSession();
      if (qrModal) qrModal.style.display = 'none';
      if (qrPollInterval) { clearInterval(qrPollInterval); qrPollInterval = null; }
      await refreshWaConnectionState();
      window.alert(
        res && res.previousPhone
          ? `WhatsApp ${res.previousPhone} disconnected.\n\nClick "Reconnect WhatsApp" and scan the QR code with your new number.`
          : 'WhatsApp disconnected. Click "Reconnect WhatsApp" to pair a number again.'
      );
    } catch (err) {
      window.alert('Could not disconnect WhatsApp. Check the server log for details.');
    } finally {
      disconnectBtn.disabled = false;
      disconnectBtn.innerHTML = originalLabel;
    }
  });

  // Keep the header honest about the live WhatsApp state.
  let waPollFailures = 0;
  async function refreshWaConnectionState() {
    const pill = document.getElementById('wa-connection-pill');
    const btn = document.getElementById('btn-disconnect-wa');
    const reconnect = document.getElementById('btn-reconnect-wa');
    if (!pill || !btn || !reconnect) return;

    const status = await aiStore.getSessionStatus();

    if (!status || status.status === 'bridge_unreachable') {
      // Back off instead of logging an error every 5 seconds. Once the bridge
      // is unreachable, stop polling until the screen is revisited.
      waPollFailures++;
      pill.style.display = 'inline-block';
      pill.textContent = 'WhatsApp: restarting…';
      pill.style.color = '#FFB703';
      btn.style.display = 'none';
      if (waPollFailures >= 2 && waStateInterval) {
        clearInterval(waStateInterval);
        waStateInterval = null;
      }
      return;
    }
    waPollFailures = 0;

    const state = status.status;
    const connected = state === 'open';
    const byUser = state === 'disconnected_by_user' || status.manuallyDisabled;
    const needsRelink = state === 'needs_relink' || status.needsRelink;

    pill.style.display = 'inline-block';
    if (connected) {
      pill.textContent = `WhatsApp: ${status.phoneNumber || 'connected'}`;
      pill.style.color = '#4BDCA1';
      btn.style.display = 'inline-flex';
      reconnect.innerHTML = '<span class="material-symbols-outlined">qr_code_scanner</span> Reconnect WhatsApp';
    } else if (needsRelink) {
      pill.textContent = 'WhatsApp: needs re-linking';
      pill.style.color = '#E63946';
      btn.style.display = 'none';
      reconnect.innerHTML = '<span class="material-symbols-outlined">qr_code_scanner</span> Reconnect WhatsApp';
    } else if (byUser) {
      pill.textContent = 'WhatsApp: disconnected';
      pill.style.color = '#E63946';
      btn.style.display = 'none';
      reconnect.innerHTML = '<span class="material-symbols-outlined">qr_code_scanner</span> Connect WhatsApp';
    } else {
      pill.textContent = `WhatsApp: ${state}`;
      pill.style.color = '#FFB703';
      btn.style.display = 'none';
      reconnect.innerHTML = '<span class="material-symbols-outlined">qr_code_scanner</span> Connect WhatsApp';
    }
  }
  // Poll the WhatsApp link state so the header pill and buttons stay correct.
  await refreshWaConnectionState();
  if (waStateInterval) clearInterval(waStateInterval);
  waStateInterval = setInterval(refreshWaConnectionState, 5000);

  async function pollQrCode() {
    const qrContainer = document.getElementById('wa-qr-container');
    const statusText = document.getElementById('wa-qr-status');
    if (!qrContainer || !statusText) return;

    let statusData;
    try {
      statusData = await aiStore.getSessionStatus();
    } catch (err) {
      statusData = null;
    }

    if (!statusData) {
      // Backend/bridge genuinely unreachable. Do not spam: show it once and
      // stop polling. Retry only when the user asks.
      console.warn('QR poll: WhatsApp status unavailable');
      clearInterval(qrPollInterval);
      qrPollInterval = null;
      showRetryButton(qrContainer, statusText,
        'Cannot reach the WhatsApp service. Close this and try again in a minute.');
      return;
    }
    qrRetryCount = 0;

    const s = statusData.status;

    if (s === 'open') {
      // Successfully authenticated — stop polling.
      clearInterval(qrPollInterval);
      qrPollInterval = null;
      const phone = statusData.phoneNumber || statusData.phone_number || '';
      qrContainer.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;gap:12px;padding:16px;">
          <span class="material-symbols-outlined" style="font-size:72px;color:#10B981;">check_circle</span>
          <p style="font-size:18px;font-weight:600;color:var(--color-on-surface);margin:0;">Connected!</p>
          ${phone ? `<p style="font-size:14px;color:var(--color-on-surface-variant);margin:0;">📱 ${phone}</p>` : ''}
        </div>`;
      statusText.textContent = 'WhatsApp is live. Messages will be handled by the AI.';
      refreshWaConnectionState();

    } else if (s === 'pending_qr' && statusData.qr_text) {
      // QR is ready — render it and keep polling (QR expires after ~60s).
      const qrUrl = 'https://api.qrserver.com/v1/create-qr-code/?size=250x250&data=' + encodeURIComponent(statusData.qr_text);
      qrContainer.innerHTML = `<img src="${qrUrl}" alt="WhatsApp QR Code" style="border-radius:8px;border:4px solid white;background:white;" />`;
      statusText.textContent = 'Scan this QR code with your WhatsApp to connect.';

    } else if (s === 'connecting') {
      // Baileys is still starting up — just show spinner, do NOT restart.
      qrContainer.innerHTML = '<div class="spinner"></div>';
      statusText.textContent = 'Connecting to WhatsApp...';

    } else if (s === 'bridge_unreachable') {
      // Bridge is restarting — wait it out quietly instead of erroring.
      qrContainer.innerHTML = '<div class="spinner"></div>';
      statusText.textContent = 'WhatsApp service is restarting...';

    } else if (s === 'needs_relink') {
      // The saved login is dead (WhatsApp logged the device out, 401).
      clearInterval(qrPollInterval);
      qrPollInterval = null;
      showRetryButton(qrContainer, statusText,
        'WhatsApp logged this device out. Click Retry and scan a fresh QR code to reconnect.');

    } else if (s === 'disconnected_by_user' || s === 'close' || s === 'closed' || s === 'not_started') {
      // Session ended or not yet started after we called /start.
      // NEVER call /start automatically here — that was the infinite loop.
      clearInterval(qrPollInterval);
      qrPollInterval = null;
      showRetryButton(qrContainer, statusText, 'Session disconnected. Click Retry to get a fresh QR code.');

    } else {
      // Unknown transient state — keep spinner, keep polling.
      qrContainer.innerHTML = '<div class="spinner"></div>';
      statusText.textContent = 'Waiting for WhatsApp... (' + (s || 'unknown') + ')';
    }
  }

  function showRetryButton(containerEl, statusTextEl, message) {
    if (!containerEl) return;
    containerEl.innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;gap:12px;">
        <span class="material-symbols-outlined" style="font-size:48px;color:var(--color-error);">link_off</span>
        <button id="btn-wa-retry" class="btn btn-secondary">Retry</button>
      </div>`;
    if (statusTextEl) statusTextEl.textContent = message;
    const retryBtn = document.getElementById('btn-wa-retry');
    if (retryBtn) {
      retryBtn.addEventListener('click', async () => {
        containerEl.innerHTML = '<div class="spinner"></div>';
        if (statusTextEl) statusTextEl.textContent = 'Starting fresh session...';
        qrRetryCount = 0;
        if (qrPollInterval) { clearInterval(qrPollInterval); qrPollInterval = null; }
        try { await api.post('/ai/sessions/default_restaurant_line/start'); } catch (_) {}
        qrPollInterval = setInterval(pollQrCode, 3000);
        pollQrCode();
      });
    }
  }

  // ---- Conversation list + auto-refresh ----
  await loadConversations();

  // Re-entering the screen must not leave the previous screen's timers running.
  if (refreshInterval) clearInterval(refreshInterval);
  if (waStateInterval) clearInterval(waStateInterval);
  refreshInterval = setInterval(() => {
    loadConversations();
    if (currentPhone) loadConversation(currentPhone, true);
  }, 3000);
}

async function loadConversations() {
  const convos = (await aiStore.getConversations()) || [];
  const listEl = document.getElementById('ai-conversation-list');
  if (!listEl) return;

  if (convos.length === 0) {
    listEl.innerHTML = '<div style="padding:24px;text-align:center;color:var(--color-on-surface-variant);">No conversations found.</div>';
    return;
  }

  listEl.innerHTML = convos.map(c => `
    <div class="ai-convo-item ${c.phone === currentPhone ? 'active' : ''}" data-phone="${c.phone}" style="padding:16px;border-bottom:1px solid var(--color-surface-container-high);cursor:pointer;transition:background 0.2s;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
        <strong>${c.customer_name || c.phone}</strong>
        <span style="font-size:12px;padding:2px 6px;border-radius:4px;background:${c.handling_state === 'AI_HANDLING' ? '#10B981' : '#F59E0B'};color:white;">${c.handling_state === 'AI_HANDLING' ? 'AI' : 'STAFF'}</span>
      </div>
      <div style="font-size:13px;color:var(--color-on-surface-variant);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;opacity:0.95;">
        ${c.last_message_text}
      </div>
    </div>
  `).join('');

  listEl.querySelectorAll('.ai-convo-item').forEach(el => {
    el.addEventListener('click', () => {
      listEl.querySelectorAll('.ai-convo-item').forEach(x => x.style.background = 'transparent');
      el.style.background = 'var(--color-surface-container-low)';
      currentPhone = el.dataset.phone;
      loadConversation(currentPhone);
    });
  });
}

async function loadConversation(phone, silent = false) {
  const msgs = (await aiStore.getMessages(phone)) || [];
  const convos = (await aiStore.getConversations()) || [];
  const convo = convos.find(c => c.phone === phone);

  const headerEl = document.getElementById('ai-conversation-header');
  const listEl = document.getElementById('ai-message-list');
  const controlsEl = document.getElementById('ai-handling-controls');
  const inputAreaEl = document.getElementById('ai-message-input-area');

  if (!headerEl || !listEl) return;

  if (convo) {
    headerEl.querySelector('h2').textContent = convo.customer_name || convo.phone;
    controlsEl.style.display = 'flex';
    if (convo.handling_state === 'AI_HANDLING') {
      document.getElementById('btn-takeover').style.display = 'block';
      document.getElementById('btn-return-ai').style.display = 'none';
      inputAreaEl.style.display = 'none';
    } else {
      document.getElementById('btn-takeover').style.display = 'none';
      document.getElementById('btn-return-ai').style.display = 'block';
      inputAreaEl.style.display = 'flex';
    }
  }

  const isScrolledToBottom = listEl.scrollHeight - listEl.clientHeight <= listEl.scrollTop + 10;

  const fmtTime = ts => {
    if (!ts) return '';
    try { return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; }
  };

  listEl.innerHTML = msgs.map(m => {
    const mine = !!m.is_from_me;
    const bubbleStyle = mine
      ? 'background:var(--color-primary-container);color:var(--color-on-primary-container);border-radius:18px 18px 4px 18px;'
      : 'background:var(--color-surface-container-highest);color:var(--color-on-surface);border-radius:18px 18px 18px 4px;';
    const timeStr = fmtTime(m.timestamp);
    return `
    <div class="ai-msg-wrap" data-msg-id="${m.id || ''}" style="align-self:${mine ? 'flex-end' : 'flex-start'};max-width:75%;display:flex;flex-direction:column;gap:0;position:relative;">
      <div class="ai-bubble" style="padding:1px 8px 1px 10px;${bubbleStyle}white-space:pre-wrap;word-break:break-word;font-size:15px;line-height:1.15;display:inline-block;cursor:pointer;" title="Click to reply">
        ${m.text}
        <span style="font-size:10px;opacity:0.6;margin-left:6px;">${timeStr}</span>
      </div>
    </div>
  `;
  }).join('');

  // Bind click-to-reply on bubbles
  listEl.querySelectorAll('.ai-bubble').forEach(bubble => {
    bubble.addEventListener('click', () => {
      const wrap = bubble.closest('.ai-msg-wrap');
      const msgId = wrap?.dataset.msgId;
      const text = bubble.textContent.trim();
      const input = document.getElementById('ai-message-input');
      if (input) {
        input.value = `> ${text}\n`;
        input.focus();
      }
    });
  });

  if (isScrolledToBottom && !silent) {
    listEl.scrollTop = listEl.scrollHeight;
  }
}
