import { aiStore } from '../aiStore.js';
import { api } from '../api.js';

let container = null;
let currentPhone = null;
let refreshInterval = null;
let waStateInterval = null;

export async function mountAiAssistant(el) {
  container = el;
  el.innerHTML = `
    <div class="ai-assistant-root" style="display:flex; flex-direction:column; height:100%; width:100%; min-height:0; flex:1; overflow:hidden; box-sizing:border-box;">
      <!-- Top Header -->
      <div style="display:flex; justify-content:space-between; align-items:center; padding:12px 24px 10px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface); flex-shrink:0;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined" style="color:#00a884; font-size:28px;">chat</span>
          <div>
            <h1 class="text-headline-sm" style="font-weight:800; color:var(--color-on-surface); margin:0;">AI Assistant</h1>
            <div class="text-label-md text-on-surface-variant" style="font-weight:600; font-size:11px;">Live WhatsApp Customer Bridge</div>
          </div>
        </div>
        <div style="display:flex; gap:10px; align-items:center;">
          <span id="wa-connection-pill" class="text-body-sm" style="display:none; font-weight:700; font-size:12px; padding:3px 10px; border-radius:99px; background:rgba(0,168,132,0.1); border:1px solid rgba(0,168,132,0.25);"></span>
          <button id="btn-disconnect-wa" class="btn btn-ghost btn-sm" style="display:none; color:#E63946; font-size:11px; font-weight:700; height:32px; border-radius:8px;">
            <span class="material-symbols-outlined" style="font-size:16px;">link_off</span> Disconnect
          </button>
          <button id="btn-reconnect-wa" class="btn btn-secondary btn-sm" style="font-size:11px; font-weight:700; height:32px; border-radius:8px; display:flex; align-items:center; gap:5px;">
            <span class="material-symbols-outlined" style="font-size:16px;">qr_code_scanner</span> Reconnect WhatsApp
          </button>
        </div>
      </div>

      <!-- QR Code Modal (Hidden by default) -->
      <div id="wa-qr-modal" style="display:none; position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.65); backdrop-filter:blur(4px); z-index:1000; align-items:center; justify-content:center;">
        <div style="background:#111b21; border:1px solid #222d34; padding:24px; border-radius:16px; text-align:center; max-width:400px; width:90%; box-shadow:0 12px 32px rgba(0,0,0,0.5);">
          <h2 class="text-heading-md" style="margin-bottom:16px; color:#e9edef; font-weight:700;">WhatsApp Login</h2>
          <div id="wa-qr-container" style="min-height:250px; display:flex; align-items:center; justify-content:center;">
             <div class="spinner"></div>
          </div>
          <p id="wa-qr-status" style="margin-top:16px; color:#8696a0; font-size:13px;"></p>
          <button id="btn-close-wa-modal" class="btn btn-primary" style="margin-top:16px; width:100%; background:#00a884; color:#111b21; font-weight:700; border-radius:10px;">Close</button>
        </div>
      </div>

      <!-- Main Full-Height Chat Workspace -->
      <div style="display:flex; gap:16px; padding:14px 24px 20px; flex:1; min-height:0; height:calc(100% - 64px); box-sizing:border-box; overflow:hidden;">
        <!-- Conversations List (WhatsApp styled sidebar) -->
        <div style="flex:0 0 340px; width:340px; background:#111b21; border-radius:12px; border:1px solid #222d34; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 4px 20px rgba(0,0,0,0.3);">
          <div style="padding:14px 16px; border-bottom:1px solid #222d34; background:#202c33; display:flex; align-items:center; justify-content:space-between; flex-shrink:0;">
            <h2 style="font-size:15px; font-weight:700; color:#e9edef; margin:0; display:flex; align-items:center; gap:8px;">
              <span class="material-symbols-outlined" style="color:#00a884; font-size:20px;">chat</span> Conversations
            </h2>
          </div>
          <div id="ai-conversation-list" style="flex:1; overflow-y:auto; background:#111b21;">
            <!-- Loaded dynamically -->
          </div>
        </div>

        <!-- Active Chat Area (WhatsApp styled conversation pane) -->
        <div style="flex:1; min-width:0; background:#0b141a; border-radius:12px; border:1px solid #222d34; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 4px 20px rgba(0,0,0,0.3);">
          <!-- Chat Header -->
          <div id="ai-conversation-header" style="padding:12px 18px; border-bottom:1px solid #222d34; background:#202c33; display:flex; justify-content:space-between; align-items:center; flex-shrink:0;">
            <div style="display:flex; align-items:center; gap:12px;">
              <div id="ai-convo-header-avatar" style="width:38px; height:38px; border-radius:50%; background:#2a3942; display:flex; align-items:center; justify-content:center; color:#8696a0; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:22px;">person</span>
              </div>
              <div>
                <h2 id="ai-convo-header-title" style="font-size:15px; font-weight:600; color:#e9edef; margin:0; line-height:1.2;">Select a conversation</h2>
                <div id="ai-convo-header-sub" style="font-size:12px; color:#8696a0; margin-top:2px;">WhatsApp Customer</div>
              </div>
            </div>
            <div id="ai-handling-controls" style="display:none; gap:8px; align-items:center;">
              <button id="btn-takeover" class="btn btn-sm" style="background:#2a3942; color:#e9edef; border:1px solid #3b4a54; font-size:12px; font-weight:600; border-radius:8px; height:32px; padding:0 12px; display:flex; align-items:center; gap:6px; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#f59e0b;">support_agent</span> Take Over
              </button>
              <button id="btn-return-ai" class="btn btn-sm" style="background:#00a884; color:#111b21; border:none; font-size:12px; font-weight:700; border-radius:8px; height:32px; padding:0 12px; display:flex; align-items:center; gap:6px; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:16px;">smart_toy</span> Return to AI
              </button>
            </div>
          </div>

          <!-- Chat Messages List -->
          <div id="ai-message-list" style="flex:1; min-height:0; overflow-y:auto; padding:16px 20px; display:flex; flex-direction:column; gap:6px; background-color:#0b141a; background-image:radial-gradient(rgba(255,255,255,0.03) 1px, transparent 1px); background-size:24px 24px;">
            <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; color:#8696a0; gap:14px; padding:40px; text-align:center;">
              <div style="width:72px; height:72px; border-radius:50%; background:#202c33; display:flex; align-items:center; justify-content:center;">
                <span class="material-symbols-outlined" style="font-size:38px; color:#00a884;">chat</span>
              </div>
              <h3 style="font-size:18px; color:#e9edef; margin:0; font-weight:600;">WhatsApp for UJ Assistant</h3>
              <p style="font-size:13px; max-width:360px; line-height:1.5; margin:0; color:#8696a0;">Select a conversation from the left to view customer messages and take over chat handling.</p>
            </div>
          </div>

          <!-- Chat Input Area -->
          <div id="ai-message-input-area" style="padding:10px 16px; border-top:1px solid #222d34; background:#202c33; display:none; align-items:center; gap:10px; flex-shrink:0;">
            <input type="text" id="ai-message-input" style="flex:1; height:42px; background:#2a3942; border:1px solid #3b4a54; border-radius:24px; padding:0 18px; color:#e9edef; font-size:14px; outline:none; box-sizing:border-box;" placeholder="Type message to customer..." />
            <button id="btn-send-message" style="width:40px; height:40px; border-radius:50%; background:#00a884; border:none; color:#111b21; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0; transition:transform 0.15s;">
              <span class="material-symbols-outlined" style="font-size:20px; font-weight:700;">send</span>
            </button>
          </div>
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

  const msgInput = document.getElementById('ai-message-input');
  if (msgInput) {
    msgInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        document.getElementById('btn-send-message').click();
      }
    });
  }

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

  // Real-time update whenever a WhatsApp message arrives via WebSocket
  const onWhatsAppMsg = () => {
    loadConversations();
    if (currentPhone) loadConversation(currentPhone, true);
  };
  window.addEventListener('rms:whatsapp_message', onWhatsAppMsg);
}

async function loadConversations() {
  const convos = (await aiStore.getConversations()) || [];
  const listEl = document.getElementById('ai-conversation-list');
  if (!listEl) return;

  if (convos.length === 0) {
    listEl.innerHTML = '<div style="padding:32px 16px;text-align:center;color:#8696a0;font-size:13px;">No conversations found.</div>';
    return;
  }

  // Auto-select first conversation if none selected yet
  if (!currentPhone && convos.length > 0) {
    currentPhone = convos[0].phone;
    loadConversation(currentPhone);
  }

  listEl.innerHTML = convos.map(c => {
    const hasName = c.customer_name && c.customer_name.trim() !== '' && c.customer_name !== c.phone;
    const displayName = hasName ? c.customer_name : c.phone;
    const subText = hasName ? `<span style="color:#00a884;font-size:11px;margin-right:4px;">${c.phone}</span> • ${c.last_message_text || ''}` : (c.last_message_text || '');
    return `
    <div class="ai-convo-item ${c.phone === currentPhone ? 'active' : ''}" data-phone="${c.phone}" style="padding:12px 16px;border-bottom:1px solid #202c33;cursor:pointer;display:flex;align-items:center;gap:12px;background:${c.phone === currentPhone ? '#2a3942' : 'transparent'};transition:background 0.15s;">
      <div style="width:40px;height:40px;border-radius:50%;background:#2a3942;display:flex;align-items:center;justify-content:center;color:#8696a0;flex-shrink:0;">
        <span class="material-symbols-outlined" style="font-size:22px;">person</span>
      </div>
      <div style="flex:1;min-width:0;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
          <span style="color:#e9edef;font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${displayName}</span>
          <span style="font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:${c.handling_state === 'AI_HANDLING' ? 'rgba(0,168,132,0.18)' : 'rgba(245,158,11,0.18)'};color:${c.handling_state === 'AI_HANDLING' ? '#00a884' : '#F59E0B'};border:1px solid ${c.handling_state === 'AI_HANDLING' ? 'rgba(0,168,132,0.4)' : 'rgba(245,158,11,0.4)'};">${c.handling_state === 'AI_HANDLING' ? 'AI' : 'STAFF'}</span>
        </div>
        <div style="font-size:12.5px;color:#8696a0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          ${subText}
        </div>
      </div>
    </div>
  `;
  }).join('');

  listEl.querySelectorAll('.ai-convo-item').forEach(el => {
    el.addEventListener('click', () => {
      listEl.querySelectorAll('.ai-convo-item').forEach(x => {
        x.classList.remove('active');
        x.style.background = 'transparent';
      });
      el.classList.add('active');
      el.style.background = '#2a3942';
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
    const titleEl = document.getElementById('ai-convo-header-title') || headerEl.querySelector('h2');
    if (titleEl) titleEl.textContent = convo.customer_name || convo.phone;
    const subEl = document.getElementById('ai-convo-header-sub');
    if (subEl) subEl.textContent = convo.customer_name ? convo.phone : 'WhatsApp Customer';
    controlsEl.style.display = 'flex';
    if (convo.handling_state === 'AI_HANDLING') {
      document.getElementById('btn-takeover').style.display = 'flex';
      document.getElementById('btn-return-ai').style.display = 'none';
      inputAreaEl.style.display = 'none';
    } else {
      document.getElementById('btn-takeover').style.display = 'none';
      document.getElementById('btn-return-ai').style.display = 'flex';
      inputAreaEl.style.display = 'flex';
    }
  }

  const isScrolledToBottom = listEl.scrollHeight - listEl.clientHeight <= listEl.scrollTop + 20;

  const fmtTime = ts => {
    if (!ts) return '';
    try { return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; }
  };

  listEl.innerHTML = msgs.map(m => {
    const mine = !!m.is_from_me;
    const bubbleBg = mine ? '#005c4b' : '#202c33';
    const bubbleRadius = mine ? '8px 8px 2px 8px' : '8px 8px 8px 2px';
    const timeStr = fmtTime(m.timestamp);
    return `
    <div class="ai-msg-wrap" data-msg-id="${m.id || ''}" style="align-self:${mine ? 'flex-end' : 'flex-start'};max-width:72%;display:flex;flex-direction:column;position:relative;">
      <div class="ai-bubble" style="padding:6px 12px 6px 12px;background:${bubbleBg};color:#e9edef;border-radius:${bubbleRadius};box-shadow:0 1px 1px rgba(0,0,0,0.25);white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.35;display:inline-block;cursor:pointer;" title="Click to reply">
        <span>${m.text}</span>
        <span style="font-size:10.5px;color:${mine ? 'rgba(233,237,239,0.65)' : '#8696a0'};margin-left:8px;display:inline-flex;align-items:center;gap:3px;float:right;margin-top:4px;">
          ${timeStr}
          ${mine ? '<span class="material-symbols-outlined" style="font-size:14px;color:#53bdeb;">done_all</span>' : ''}
        </span>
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
