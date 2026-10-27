import { aiStore } from '../aiStore.js';
import { api } from '../api.js';
import { showToast } from '../main.js';
import { showConfirm } from '../utils/confirm.js';
import { formatCurrency } from '../formatCurrency.js';

let container = null;
let currentPhone = null;
let refreshInterval = null;
let waStateInterval = null;

/**
 * Transcript "unseen message" bookkeeping.
 *
 * The transcript re-renders every few seconds, so the pane must know which
 * messages it has already shown. Anything appearing after the first render is
 * genuinely new: it is highlighted and the view is pinned to it, so staff
 * cannot scroll past an answer without seeing it.
 *
 * A highlight means UNREAD, and a message stops being unread as soon as the
 * operator has actually looked at it — it does NOT wait for a click. Clicking
 * the bubble still marks it read immediately, but staff reading a transcript
 * never click anything, so leaving the tag on until a click left every message
 * permanently badged "New" long after it had been dealt with.
 *
 * Rules:
 *   - visible in the transcript for UNSEEN_DWELL_MS  -> read, tag cleared
 *   - clicked                                          -> read at once
 *   - scrolled out of view before the dwell elapses   -> stays unread, so
 *     scrolling back up still shows what was never looked at
 */
const UNSEEN_DWELL_MS = 2000;
const UNSEEN_TICK_MS = 300;

let renderedMsgIds = new Set();
let highlightedMsgIds = new Set();
let transcriptPrimed = false;
let unseenVisibleSince = new Map();
let unseenTicker = null;

/** Forget per-conversation state when the operator opens a different chat. */
function resetTranscriptState() {
  renderedMsgIds = new Set();
  highlightedMsgIds = new Set();
  transcriptPrimed = false;
  unseenVisibleSince = new Map();
  stopUnseenTicker();
}

/** Mark a message as read: drop the tag now and forever. */
function acknowledgeMessage(id, wrapEl) {
  if (!id || !highlightedMsgIds.has(id)) return;
  highlightedMsgIds.delete(id);
  unseenVisibleSince.delete(id);
  wrapEl?.classList.remove('ai-msg-wrap--unseen');
}

function stopUnseenTicker() {
  if (unseenTicker) {
    clearInterval(unseenTicker);
    unseenTicker = null;
  }
}

/**
 * Clear the "New" tag on messages the operator has had on screen long enough to
 * have read. Runs on a light timer rather than IntersectionObserver because the
 * transcript is re-rendered wholesale every few seconds, which would rebuild
 * the observer each time.
 */
function startUnseenTicker(listEl) {
  stopUnseenTicker();

  const tick = () => {
    const nodes = Array.from(listEl.querySelectorAll('.ai-msg-wrap--unseen'));
    if (nodes.length === 0) {
      stopUnseenTicker();
      return;
    }

    const pane = listEl.getBoundingClientRect();
    const now = Date.now();

    for (const el of nodes) {
      const id = el.dataset.msgId;
      if (!id) continue;

      const box = el.getBoundingClientRect();
      const onScreen = box.bottom > pane.top && box.top < pane.bottom;
      if (!onScreen) {
        unseenVisibleSince.delete(id);
        continue;
      }
      if (!unseenVisibleSince.has(id)) unseenVisibleSince.set(id, now);
    }

    for (const el of nodes) {
      const id = el.dataset.msgId;
      const since = unseenVisibleSince.get(id);
      if (since !== undefined && now - since >= UNSEEN_DWELL_MS) {
        acknowledgeMessage(id, el);
      }
    }
  };

  unseenTicker = setInterval(tick, UNSEEN_TICK_MS);
  // Tag the currently visible ones immediately so the dwell starts now rather
  // than one tick later.
  tick();
}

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
              <button id="btn-clear-convo" class="btn btn-sm" title="Delete this entire conversation from the POS transcript" style="background:#2a3942; color:#e9edef; border:1px solid #3b4a54; font-size:12px; font-weight:600; border-radius:8px; height:32px; padding:0 12px; display:flex; align-items:center; gap:6px; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#ef4444;">delete_sweep</span> Clear Chat
              </button>
              <button id="btn-takeover" class="btn btn-sm" style="background:#2a3942; color:#e9edef; border:1px solid #3b4a54; font-size:12px; font-weight:600; border-radius:8px; height:32px; padding:0 12px; display:flex; align-items:center; gap:6px; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#f59e0b;">support_agent</span> Take Over
              </button>
              <button id="btn-return-ai" class="btn btn-sm" style="background:#00a884; color:#111b21; border:none; font-size:12px; font-weight:700; border-radius:8px; height:32px; padding:0 12px; display:flex; align-items:center; gap:6px; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:16px;">smart_toy</span> Return to AI
              </button>
            </div>
          </div>

          <!-- Handover banner: the assistant has asked for a person -->
          <div id="ai-handover-banner" style="display:none; align-items:center; gap:12px; padding:12px 18px;
               background:linear-gradient(90deg, rgba(245,158,11,0.22), rgba(245,158,11,0.08));
               border-bottom:1px solid rgba(245,158,11,0.45); flex-shrink:0;">
            <span class="material-symbols-outlined" style="font-size:24px; color:#F59E0B;">support_agent</span>
            <div style="flex:1; min-width:0;">
              <div style="font-size:13px; font-weight:800; color:#F59E0B; letter-spacing:0.4px; text-transform:uppercase;">
                This guest needs a staff member
              </div>
              <div id="ai-handover-reason" style="font-size:12.5px; color:#e9edef; margin-top:2px;"></div>
            </div>
            <button id="btn-got-it" style="background:#F59E0B; color:#111b21; border:none; font-size:12px; font-weight:800;
                 border-radius:8px; height:32px; padding:0 14px; cursor:pointer; flex-shrink:0; display:flex; align-items:center; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:16px;">check</span> I've got it
            </button>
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

  // "I've got it" clears the handover flag without taking the chat over. The
  // assistant can keep handling follow-ups while the person deals with the
  // payment or the table in front of them.
  document.getElementById('btn-got-it').addEventListener('click', async () => {
    if (!currentPhone) return;
    try {
      await aiStore.acknowledgeHandover(currentPhone);
      updateHandoverBanner({ needs_handover: false });
      loadConversations();
    } catch (err) {
      console.error('Failed to acknowledge handover:', err);
    }
  });

  document.getElementById('btn-return-ai').addEventListener('click', async () => {
    if (!currentPhone) return;
    await aiStore.setHandlingState(currentPhone, 'AI_HANDLING');
    await loadConversation(currentPhone);
    loadConversations();
  });

  // Clear the whole conversation from the POS transcript. The WhatsApp session
  // and the customer's own copy are untouched.
  document.getElementById('btn-clear-convo').addEventListener('click', async (e) => {
    if (!currentPhone) return;
    const phone = currentPhone;
    const ok = await showConfirm(
      'Delete this entire conversation from the POS transcript?<br><span style="opacity:0.75;font-size:12px;">Messages stay on the customer\'s phone.</span>',
      e.currentTarget,
      { danger: true, okLabel: 'Clear Chat' }
    );
    if (!ok) return;
    try {
      await aiStore.clearConversation(phone);
      currentPhone = null;
      showToast('Conversation cleared', 'success');
      loadConversations();
    } catch (err) {
      showToast(err?.message || 'Could not clear the conversation', 'error');
    }
  });

  document.getElementById('btn-send-message').addEventListener('click', async () => {
    if (!currentPhone) return;
    const input = document.getElementById('ai-message-input');
    const text = input.value.trim();
    if (!text) return;

    const btn = document.getElementById('btn-send-message');
    btn.disabled = true;
    try {
      await aiStore.sendMessage(currentPhone, text);
      input.value = '';
      setTimeout(() => loadConversation(currentPhone), 500);
    } catch (err) {
      // The server explains itself — "bridge unreachable", "session not open",
      // "rejected" — and a bare "Failed to send message" throws all of that
      // away. Staff cannot tell a Wi-Fi problem from a disconnected phone, and
      // an alert() in the middle of a themed screen is the wrong place for it.
      //
      // The typed text is deliberately left in the box: the message was NOT
      // sent, so losing it would make them retype what they just wrote.
      console.error(err);
      showToast(err?.message || 'Could not send the message. Please try again.', 'error');
    } finally {
      btn.disabled = false;
      input.focus();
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
      showToast(
        res && res.previousPhone
          ? `WhatsApp ${res.previousPhone} disconnected. Click "Reconnect WhatsApp" and scan the QR code with your new number.`
          : 'WhatsApp disconnected. Click "Reconnect WhatsApp" to pair a number again.',
        'info',
        8000,
      );
    } catch (err) {
      console.error(err);
      showToast(err?.message || 'Could not disconnect WhatsApp. Check the server log for details.', 'error');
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
  // Re-entering the screen is a fresh start: a role change (or a manager
  // unlocking the screen for you) has to be able to paint again.
  conversationsForbidden = false;
  noAccessRendered = false;
  await loadConversations();

  // Re-entering the screen must not leave the previous screen's timers running.
  if (refreshInterval) clearInterval(refreshInterval);
  if (waStateInterval) clearInterval(waStateInterval);
  refreshInterval = setInterval(() => {
    loadConversations().then(() => {
      // A refusal ends the poll: there is nothing a retry can change, and a
      // three-second 403 loop is a firehose against the server.
      if (conversationsForbidden) {
        if (refreshInterval) clearInterval(refreshInterval);
        refreshInterval = null;
      }
    });
    if (currentPhone && !conversationsForbidden) loadConversation(currentPhone, true);
  }, 3000);

  // Real-time update whenever a WhatsApp message arrives via WebSocket
  const onWhatsAppMsg = () => {
    loadConversations();
    if (currentPhone) loadConversation(currentPhone, true);
  };
  window.addEventListener('rms:whatsapp_message', onWhatsAppMsg);
}

// True once the server has refused this user's access to the conversation list.
// Every poll and every refresh checks it, so a forbidden screen goes quiet
// instead of hammering the endpoint for as long as it stays open.
let conversationsForbidden = false;
let noAccessRendered = false;

function updateHandoverBanner(convo) {
  const banner = document.getElementById('ai-handover-banner');
  if (!banner) return;

  if (convo && convo.needs_handover) {
    const reasonEl = document.getElementById('ai-handover-reason');
    if (reasonEl) reasonEl.textContent = convo.handover_reason || 'The assistant asked for a staff member.';
    banner.style.display = 'flex';
    return;
  }
  banner.style.display = 'none';
}

/**
 * Tell the user plainly that their role cannot read customer conversations,
 * rather than showing an empty list that looks like "no messages yet".
 *
 * This must never touch a transcript that is already on screen. It is called
 * from the three-second poll, and a poll that overwrites the message pane
 * blanks the customer's whole conversation history every three seconds — the
 * exact thing a support screen exists to show. It also runs only once; the poll
 * keeps hitting the same refusal and re-rendering the same notice.
 */
function renderNoAccess() {
  if (noAccessRendered) return;
  noAccessRendered = true;

  const listEl = document.getElementById('ai-conversation-list');
  if (listEl) {
    listEl.innerHTML = `
      <div style="padding:32px 20px;text-align:center;color:#8696a0;font-size:13px;line-height:1.6;">
        <span class="material-symbols-outlined"
              style="font-size:40px;color:#54656f;display:block;margin-bottom:12px;">lock</span>
        <strong style="display:block;color:#e9edef;font-size:14px;margin-bottom:6px;">
          WhatsApp conversations are restricted
        </strong>
        Your role cannot read customer messages.<br>
        Ask a manager or superadmin to view them.
      </div>`;
  }

  // Only paint the empty state if nothing is open. If a conversation is already
  // showing, leave it alone — the history is the most valuable thing on screen.
  const messageList = document.getElementById('ai-message-list');
  const hasTranscript = messageList && messageList.querySelector('.ai-msg-wrap');
  if (messageList && !hasTranscript) {
    messageList.innerHTML = `
      <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;
                  height:100%;gap:10px;color:#8696a0;font-size:13px;text-align:center;padding:24px;">
        <span class="material-symbols-outlined" style="font-size:38px;color:#54656f;">lock</span>
        <span>No access to this conversation.</span>
      </div>`;
  }
}

async function loadConversations() {
  let convos;
  try {
    convos = (await aiStore.getConversations()) || [];
  } catch (err) {
    // Being refused is not the same as there being nothing to read, and it is
    // not worth retrying. Stop the poll and say why.
    if (err && err.status === 403) {
      renderNoAccess();
      return;
    }
    throw err;
  }
  conversationsForbidden = false;
  noAccessRendered = false;
  const listEl = document.getElementById('ai-conversation-list');
  if (!listEl) return;

  if (convos.length === 0) {
    listEl.innerHTML = '<div style="padding:32px 16px;text-align:center;color:#8696a0;font-size:13px;">No conversations found.</div>';
    return;
  }

  // Auto-select first conversation if none selected yet
  if (!currentPhone && convos.length > 0) {
    currentPhone = convos[0].phone;
    resetTranscriptState();
    loadConversation(currentPhone);
  }

  listEl.innerHTML = convos.map(c => {
    const hasName = c.customer_name && c.customer_name.trim() !== '' && c.customer_name !== c.phone;
    const displayName = hasName ? c.customer_name : c.phone;
    const subText = hasName ? `<span style="color:#00a884;font-size:11px;margin-right:4px;">${c.phone}</span> • ${c.last_message_text || ''}` : (c.last_message_text || '');
    const needsStaff = !!c.needs_handover;
    const isActive = c.phone === currentPhone;

    // A chat waiting on a person has to be impossible to miss. A coloured row
    // alone reads as "unread", which is a different problem — the amber edge,
    // the raised icon and the explicit "NEEDS STAFF" line say what it is and
    // what to do about it.
    const rowStyle = needsStaff
      ? `padding:12px 16px;border-bottom:1px solid #202c33;cursor:pointer;display:flex;align-items:center;gap:12px;
         background:${isActive ? '#3a2f22' : 'rgba(245,158,11,0.10)'};
         box-shadow:inset 4px 0 0 #F59E0B;transition:background 0.15s;`
      : `padding:12px 16px;border-bottom:1px solid #202c33;cursor:pointer;display:flex;align-items:center;gap:12px;
         background:${isActive ? '#2a3942' : 'transparent'};transition:background 0.15s;`;

    const avatar = needsStaff
      ? `<div style="width:40px;height:40px;border-radius:50%;background:rgba(245,158,11,0.2);border:1px solid rgba(245,158,11,0.55);
                display:flex;align-items:center;justify-content:center;color:#F59E0B;flex-shrink:0;position:relative;">
           <span class="material-symbols-outlined" style="font-size:22px;">support_agent</span>
           <span class="handover-dot" style="position:absolute;top:-2px;right:-2px;width:12px;height:12px;border-radius:50%;
                background:#F59E0B;border:2px solid #111b21;"></span>
         </div>`
      : `<div style="width:40px;height:40px;border-radius:50%;background:#2a3942;display:flex;align-items:center;justify-content:center;color:#8696a0;flex-shrink:0;">
           <span class="material-symbols-outlined" style="font-size:22px;">person</span>
         </div>`;

    const handoverBanner = needsStaff
      ? `<div style="display:flex;align-items:center;gap:6px;margin-top:6px;">
           <span class="material-symbols-outlined"
                 style="font-size:14px;color:#F59E0B;">priority_high</span>
           <span style="font-size:11px;font-weight:800;letter-spacing:0.4px;color:#F59E0B;
                        text-transform:uppercase;">Needs staff</span>
           <span style="font-size:11.5px;color:#c9a227;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
             ${c.handover_reason || 'Assistant asked for a staff member'}
           </span>
         </div>`
      : '';

    // What this guest actually ordered. The transcript says an order was
    // placed; this says which one and what it came to, which is the difference
    // between reading a chat and being able to act on it.
    const orderLine = (c.orders && c.orders.length)
      ? `<div style="display:flex;align-items:center;gap:6px;margin-top:5px;font-size:11.5px;color:#8696a0;">
           <span class="material-symbols-outlined" style="font-size:13px;">receipt_long</span>
           <span>${c.orders.length} order${c.orders.length > 1 ? 's' : ''}:
             <strong style="color:#00a884;">${c.orders[0].order_id}</strong>
             ${formatCurrency(c.orders[0].total)}
             ${c.orders.length > 1 ? `+${c.orders.length - 1} more` : ''}
           </span>
         </div>`
      : '';

    return `
    <div class="ai-convo-item ${isActive ? 'active' : ''} ${needsStaff ? 'needs-handover' : ''}"
         data-phone="${c.phone}" style="${rowStyle}">
      ${avatar}
      <div style="flex:1;min-width:0;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;">
          <span style="color:#e9edef;font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${displayName}</span>
          <span style="font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;flex-shrink:0;background:${c.handling_state === 'AI_HANDLING' ? 'rgba(0,168,132,0.18)' : 'rgba(245,158,11,0.18)'};color:${c.handling_state === 'AI_HANDLING' ? '#00a884' : '#F59E0B'};border:1px solid ${c.handling_state === 'AI_HANDLING' ? 'rgba(0,168,132,0.4)' : 'rgba(245,158,11,0.4)'};">${c.handling_state === 'AI_HANDLING' ? 'AI' : 'STAFF'}</span>
        </div>
        <div style="font-size:12.5px;color:#8696a0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
          ${subText}
        </div>
        ${orderLine}
        ${handoverBanner}
      </div>
    </div>
  `;
  }).join('');

  listEl.querySelectorAll('.ai-convo-item').forEach(el => {
    el.addEventListener('click', () => {
      listEl.querySelectorAll('.ai-convo-item').forEach(x => {
        x.classList.remove('active');
        x.style.background = x.classList.contains('needs-handover')
          ? 'rgba(245,158,11,0.10)'
          : 'transparent';
      });
      el.classList.add('active');
      el.style.background = el.classList.contains('needs-handover') ? '#3a2f22' : '#2a3942';
      if (currentPhone !== el.dataset.phone) {
        // A different chat has its own "unseen" set; keeping the old one would
        // highlight this conversation's history as if it had just arrived.
        resetTranscriptState();
      }
      currentPhone = el.dataset.phone;
      loadConversation(currentPhone);
    });
  });
}

async function loadConversation(phone, silent = false) {
  const msgs = (await aiStore.getMessages(phone)) || [];
  const convos = (await aiStore.getConversations()) || [];
  const convo = convos.find(c => c.phone === phone);

  // Someone is looking at this chat, so the guest's message gets its blue tick.
  // Sorted rather than taking the last element because the transcript's order
  // is not something to rely on, and deduplicated by message id inside the store
  // so this screen's polling does not resend a receipt.
  const newestFromGuest = msgs
    .filter(m => !m.is_from_me)
    .sort((a, b) => (a.timestamp - b.timestamp))
    .pop();
  if (newestFromGuest) {
    aiStore.markConversationRead(phone, newestFromGuest.id);
  }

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
    updateHandoverBanner(convo);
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
  const scrollBefore = listEl.scrollTop;

  // Work out what actually arrived since the last paint.
  //
  // The first paint of a conversation is a backfill of history, not news, so
  // nothing is highlighted then — otherwise opening a chat would light up its
  // entire history.
  const incoming = [];
  const isFirstPaint = !transcriptPrimed;
  if (transcriptPrimed) {
    for (const m of msgs) {
      const id = String(m.id || '');
      if (!id || renderedMsgIds.has(id)) continue;
      incoming.push(id);
      highlightedMsgIds.add(id);
    }
  }
  renderedMsgIds = new Set(msgs.map(m => String(m.id || '')).filter(Boolean));
  transcriptPrimed = true;

  const fmtTime = ts => {
    if (!ts) return '';
    try { return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; }
  };

  listEl.innerHTML = msgs.map(m => {
    const mine = !!m.is_from_me;
    const bubbleBg = mine ? '#005c4b' : '#202c33';
    const bubbleRadius = mine ? '8px 8px 2px 8px' : '8px 8px 8px 2px';
    const timeStr = fmtTime(m.timestamp);
    const msgId = String(m.id || '').replace(/"/g, '&quot;');
    const isNew = msgId && highlightedMsgIds.has(msgId);
    return `
    <div class="ai-msg-wrap${isNew ? ' ai-msg-wrap--unseen' : ''}" data-msg-id="${msgId}" style="align-self:${mine ? 'flex-end' : 'flex-start'};max-width:72%;display:flex;flex-direction:column;position:relative;">
      <div class="ai-bubble" style="padding:6px 12px 6px 12px;background:${bubbleBg};color:#e9edef;border-radius:${bubbleRadius};box-shadow:0 1px 1px rgba(0,0,0,0.25);white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.35;display:inline-block;cursor:pointer;" title="Click to reply">
        <span>${m.text}</span>
        <span style="font-size:10.5px;color:${mine ? 'rgba(233,237,239,0.65)' : '#8696a0'};margin-left:8px;display:inline-flex;align-items:center;gap:3px;float:right;margin-top:4px;">
          ${timeStr}
          ${mine ? '<span class="material-symbols-outlined" style="font-size:14px;color:#53bdeb;">done_all</span>' : ''}
        </span>
      </div>
      ${msgId ? `<button class="ai-msg-delete" data-msg-id="${msgId}" title="Delete this message from the POS transcript" style="align-self:${mine ? 'flex-end' : 'flex-start'};margin-top:2px;display:flex;align-items:center;gap:3px;background:none;border:none;color:#8696a0;font-size:10.5px;cursor:pointer;padding:2px 4px;opacity:0.55;font-family:inherit;">
        <span class="material-symbols-outlined" style="font-size:13px;">delete</span> Delete
      </button>` : ''}
    </div>
  `;
  }).join('');

  // Bind click-to-reply on bubbles
  listEl.querySelectorAll('.ai-bubble').forEach(bubble => {
    bubble.addEventListener('click', () => {
      const wrap = bubble.closest('.ai-msg-wrap');
      const msgId = wrap?.dataset.msgId;
      const text = bubble.textContent.trim();

      // Clicking reads the message immediately; reading it on screen for a
      // moment does the same (see startUnseenTicker).
      acknowledgeMessage(msgId, wrap);

      const input = document.getElementById('ai-message-input');
      if (input) {
        input.value = `> ${text}\n`;
        input.focus();
      }
    });
  });

  // Per-message delete. Removes it from the POS transcript only — the message
  // remains on the customer's phone, so the confirm says so.
  listEl.querySelectorAll('.ai-msg-delete').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const msgId = btn.dataset.msgId;
      if (!msgId) return;
      const ok = await showConfirm(
        'Delete this message from the POS transcript?<br><span style="opacity:0.75;font-size:12px;">It stays on the customer\'s phone.</span>',
        btn,
        { danger: true, okLabel: 'Delete' }
      );
      if (!ok) return;
      try {
        await aiStore.deleteMessage(phone, msgId);
        showToast('Message deleted from the transcript', 'success');
        loadConversations(true);
        loadConversation(phone, true);
      } catch (err) {
        showToast(err?.message || 'Could not delete the message', 'error');
      }
    });
  });

  // Scroll handling.
  //
  // innerHTML replacement resets scrollTop to 0, so the position has to be
  // re-established deliberately:
  //  - when messages just arrived, jump to the newest one no matter where staff
  //    had scrolled, so an answer can never land off-screen unnoticed;
  //  - otherwise put the operator back exactly where they were, so reading back
  //    through history is not yanked to the top every few seconds.
  if (incoming.length > 0 || isFirstPaint || (isScrolledToBottom && !silent)) {
    // Wait a frame so the freshly rendered bubbles have been laid out and the
    // scrollHeight is the new one.
    requestAnimationFrame(() => {
      listEl.scrollTop = listEl.scrollHeight;
      // Start the read timer only once the message is actually on screen and
      // laid out — measuring before layout would read every tag as "not visible".
      startUnseenTicker(listEl);
    });
  } else {
    listEl.scrollTop = scrollBefore;
    startUnseenTicker(listEl);
  }
}
