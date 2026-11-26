import { aiStore } from '../aiStore.js';
import { api, apiOrigin, fulfillOrder } from '../api.js';
import { showToast } from '../main.js';
import { showConfirm } from '../utils/confirm.js';
import { formatCurrency } from '../formatCurrency.js';
import { settingsStore } from '../settingsStore.js';
import { requestManagerApproval } from '../components/managerApproval.js';
import { ws } from '../ws.js';
import { inventoryStore } from '../inventoryStore.js';
import { getCurrentUser, getRole, hasRole, Roles } from '../auth.js';
import { staffStore } from '../staffStore.js';
import { printReceipt, resolveReceiptExtraCharges } from '../receiptPrinter.js';
import { openAIMenuAvailabilityModal } from '../components/aiMenuAvailabilityModal.js';

let container = null;
let currentPhone = null;
let refreshInterval = null;
let waStateInterval = null;
let waBankUnsub = null;
let waMsgListener = null;
let wsOrderChangedListener = null;
let attachDocClickListener = null;
let waWakeFocusListener = null;
let waWakeVisibilityListener = null;
let waWakeOnlineListener = null;
let waPendingReply = null; // { id, text, sender }
let waMultiSelectMode = false;
let waSelectedMsgIds = new Set();
let waContextOverlayOpen = false;
const recentWsMsgsByPhone = new Map();
const recentWsConvos = new Map();

function resolveEffectiveWhatsAppBank() {
  const waBank = settingsStore.getBankDetails('WHATSAPP') || {};
  const restBank = settingsStore.getBankDetails('RESTAURANT') || {};
  return {
    bankName: waBank.bankName || restBank.bankName || '',
    accountNumber: waBank.accountNumber || restBank.accountNumber || '',
    accountName: waBank.accountName || restBank.accountName || 'UJ Kitchen & Bar',
  };
}

function updateWaBankPill() {
  const { bankName, accountNumber } = resolveEffectiveWhatsAppBank();
  let label = 'Set Bank Account';
  if (bankName && accountNumber) {
    label = `${bankName}: ${accountNumber}`;
  } else if (accountNumber) {
    label = `Acct: ${accountNumber}`;
  }
  const bankPillText = document.getElementById('wa-bank-pill-text');
  if (bankPillText) bankPillText.textContent = label;
  const mobBankText = document.getElementById('mob-wa-bank-text');
  if (mobBankText) mobBankText.textContent = label;
}

function setMobileChatOpen(open) {
  const split = document.getElementById('ai-assistant-split-container');
  const root = split ? split.closest('.ai-assistant-root') : document.querySelector('.ai-assistant-root');
  if (split) split.classList.toggle('ai-mobile-chat-open', !!open);
  if (root) root.classList.toggle('ai-mobile-chat-open', !!open);
}

function canCurrentUserManageSettings() {
  try {
    if (hasRole(Roles.SUPERADMIN)) return true;
    const user = getCurrentUser();
    const uid = user?.id || user?.sub || '';
    const role = getRole() || user?.role || '';
    if (typeof staffStore.hasStaffPermission === 'function') {
      return !!staffStore.hasStaffPermission(uid, role, 'Manage Roles');
    }
  } catch (_) { }
  return false;
}

function openWaBankInfoModal() {
  const { bankName, accountNumber, accountName } = resolveEffectiveWhatsAppBank();
  let modal = document.getElementById('wa-bank-info-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'wa-bank-info-modal';
    modal.style.cssText = 'position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.68); backdrop-filter:blur(4px); z-index:1100; display:flex; align-items:center; justify-content:center; padding:16px;';
    document.body.appendChild(modal);
  }
  modal.style.display = 'flex';
  modal.innerHTML = `
    <div style="background:var(--wa-bg, #111b21); border:1px solid var(--wa-divider, #222d34); border-radius:14px; max-width:400px; width:100%; overflow:hidden; box-shadow:0 12px 32px rgba(0,0,0,0.6);">
      <div style="padding:14px 18px; border-bottom:1px solid var(--wa-divider, #222d34); background:var(--wa-surface, #202c33); display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="color:var(--wa-accent, #00a884); font-size:20px;">account_balance</span>
          <strong style="color:var(--wa-text, #e9edef); font-size:14px;">WhatsApp Receiving Bank Account</strong>
        </div>
        <button type="button" id="btn-close-wa-bank-info" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; padding:2px;">
          <span class="material-symbols-outlined" style="font-size:18px;">close</span>
        </button>
      </div>
      <div style="padding:18px; display:flex; flex-direction:column; gap:10px;">
        <div style="background:var(--wa-card, #182229); border:1px solid var(--wa-border-soft, #2a3942); border-radius:10px; padding:12px 14px; display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; text-transform:uppercase; color:var(--wa-text-2, #8696a0); font-weight:700;">Bank Name</div>
          <div style="font-size:14px; font-weight:700; color:var(--wa-text, #e9edef);">${escapeHtml(bankName || 'Not Set')}</div>
          <div style="font-size:11px; text-transform:uppercase; color:var(--wa-text-2, #8696a0); font-weight:700; margin-top:6px;">Account Number</div>
          <div style="font-size:16px; font-weight:800; color:var(--wa-accent, #00a884); letter-spacing:0.5px;">${escapeHtml(accountNumber || 'Not Set')}</div>
          <div style="font-size:11px; text-transform:uppercase; color:var(--wa-text-2, #8696a0); font-weight:700; margin-top:6px;">Account Name</div>
          <div style="font-size:13px; font-weight:600; color:var(--wa-text-3, #d1d7db);">${escapeHtml(accountName || 'UJ Kitchen & Bar')}</div>
        </div>
        <div style="font-size:11.5px; color:var(--wa-text-2, #8696a0); line-height:1.45;">
          Only Direct Bank Transfer is accepted for WhatsApp orders. Ask a Superadmin to update this account under Settings → General → WhatsApp Hub.
        </div>
        <button type="button" id="btn-copy-wa-bank-info" style="height:38px; background:var(--wa-accent, #00a884); border:none; border-radius:8px; color:var(--wa-on-accent, #111b21); font-size:12.5px; font-weight:800; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
          <span class="material-symbols-outlined" style="font-size:17px;">content_copy</span> Copy Account Details
        </button>
      </div>
    </div>
  `;
  modal.querySelector('#btn-close-wa-bank-info')?.addEventListener('click', () => {
    modal.style.display = 'none';
  });
  modal.querySelector('#btn-copy-wa-bank-info')?.addEventListener('click', async () => {
    const txt = `Bank: ${bankName}\nAccount Number: ${accountNumber}\nAccount Name: ${accountName}`;
    try {
      await navigator.clipboard.writeText(txt);
      showToast('WhatsApp bank details copied!', 'success');
    } catch (_) {
      showToast('Could not copy bank details', 'warning');
    }
  });
}

let pendingAttachment = null;
let mediaRecorder = null;
let recordedAudioChunks = [];
let recordingInterval = null;
let recordingSeconds = 0;
let recordingStartTime = 0;

let waActiveSidebarTab = 'chats'; // 'chats' | 'bills'
let waBillFilter = 'all'; // 'all' | 'needs_fee' | 'awaiting_payment' | 'receipt_uploaded' | 'confirmed'
let waBillsSearch = '';
let waChatsSearch = '';
let waChatsServerSearchResults = new Map();
let waChatsSearchTimer = null;
let waChatsSearchSeq = 0;
let cachedPendingBills = [];
let cachedConvos = [];
let cachedMsgs = [];
let lastRenderedMsgsSig = '';
let renderedChatPhone = null;
let pendingScrollUnreadCount = 0;

let waInChatSearchOpen = false;
let waInChatSearchQuery = '';
let waInChatMatchIndex = 0;
let waInChatTotalHits = 0;
let chatSearchKeyListener = null;
let scrollPinGeneration = 0;
let activeScrollCleanup = null;
let loadConvoSeq = 0;
let loadConvosSeq = 0;
let activeModalPhone = null;
let awaitingChargesDocClickCleanup = null;
// Explicit per-conversation ("phone:orderId") staging panel open state.
// Panels stay collapsed inside a customer's chat until opened by the user.
const userOpenedStagingKeys = new Set();

function isAiScreenActive() {
  return !!container && container.isConnected && container.classList.contains('screen--active');
}

function getAiZoomFactor() {
  try {
    const splitContainer = document.getElementById('ai-assistant-split-container');
    if (splitContainer && splitContainer.clientWidth > 0) {
      const rectW = splitContainer.getBoundingClientRect().width;
      if (rectW > 0) return rectW / splitContainer.clientWidth;
    }
    const rawVar = getComputedStyle(document.documentElement).getPropertyValue('--ui-font-scale');
    const val = parseFloat(rawVar);
    if (Number.isFinite(val) && val > 0) return val;
  } catch (_) { }
  return 1;
}

function resetActiveStagingUI() {
  activeStagedPhone = null;
  activeStagedOrderId = null;
  activeStagedItemsSig = null;
  isEditingCharges = false;
  pendingExtraCharges = [];
  pendingOrderItems = [];
  isEditingDeliveryAddress = false;
  activeDeliveryAddressOrder = null;
  userOpenedStagingKeys.clear();
  activeModalPhone = null;
  if (awaitingChargesDocClickCleanup) {
    try { awaitingChargesDocClickCleanup(); } catch (_) { }
    awaitingChargesDocClickCleanup = null;
  }
  const panel = document.getElementById('ai-chat-staging-panel');
  if (panel) {
    panel.style.display = 'none';
    panel.innerHTML = '';
    panel.dataset.view = '';
    panel.dataset.phone = '';
    panel.dataset.orderId = '';
    panel.dataset.collapsedSig = '';
  }
  ['ai-order-workflow-modal', 'ai-payment-confirmed-modal', 'ai-rider-modal', 'ai-receipt-lightbox', 'ai-msg-context-overlay'].forEach(id => {
    const node = document.getElementById(id);
    if (node) node.remove();
  });
  const chatActionsModal = document.getElementById('ai-chat-actions-modal');
  if (chatActionsModal) chatActionsModal.style.display = 'none';
  clearReplyPreview();
  clearAttachmentPreview();
}

// Cache known voice note durations (in seconds) keyed by media URL path
const voiceNoteDurationCache = new Map();
let sharedDecodeAudioCtx = null;

function getStoredVoiceDurations() {
  try {
    return JSON.parse(localStorage.getItem('rms_vn_durations') || '{}') || {};
  } catch (_) {
    return {};
  }
}

function normalizeVoiceUrlKey(url) {
  const s = String(url || '').trim();
  const idx = s.indexOf('/media/receipts/');
  return idx >= 0 ? s.slice(idx) : s;
}

function saveKnownVoiceDuration(url, sec) {
  const key = normalizeVoiceUrlKey(url);
  const val = Math.max(1, Math.round(Number(sec) || 1));
  if (!key || !val) return;
  voiceNoteDurationCache.set(key, val);
  try {
    const map = getStoredVoiceDurations();
    map[key] = val;
    localStorage.setItem('rms_vn_durations', JSON.stringify(map));
  } catch (_) { }
}

function getKnownVoiceDuration(url) {
  const key = normalizeVoiceUrlKey(url);
  if (!key) return 0;
  if (voiceNoteDurationCache.has(key)) {
    const cached = voiceNoteDurationCache.get(key);
    if (typeof cached === 'number' && cached > 0) return cached;
  }
  const match = key.match(/_d(\d+)_/i);
  if (match) {
    const d = Math.max(1, parseInt(match[1], 10));
    voiceNoteDurationCache.set(key, d);
    return d;
  }
  const stored = getStoredVoiceDurations()[key];
  if (stored && Number(stored) > 0) {
    const d = Math.max(1, Math.round(Number(stored)));
    voiceNoteDurationCache.set(key, d);
    return d;
  }
  return 0;
}

function formatVoiceDuration(sec) {
  const total = Math.max(1, Math.round(Number(sec) || 1));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

async function resolveVoiceNoteDuration(rawUrl) {
  if (!rawUrl) return 0;
  const known = getKnownVoiceDuration(rawUrl);
  if (known > 0) return known;
  const key = normalizeVoiceUrlKey(rawUrl);
  if (voiceNoteDurationCache.has(key)) return voiceNoteDurationCache.get(key);

  const p = (async () => {
    try {
      const resp = await fetch(rawUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const arr = await resp.arrayBuffer();
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) throw new Error('No AudioContext');
      if (!sharedDecodeAudioCtx || sharedDecodeAudioCtx.state === 'closed') {
        sharedDecodeAudioCtx = new AudioCtx();
      }
      const decoded = await sharedDecodeAudioCtx.decodeAudioData(arr.slice(0));
      const durationSec = Math.max(1, Math.round(decoded.duration || 1));
      saveKnownVoiceDuration(rawUrl, durationSec);
      return durationSec;
    } catch (_) {
      voiceNoteDurationCache.set(key, 0);
      return 0;
    }
  })();

  voiceNoteDurationCache.set(key, p);
  return p;
}

function hydrateVoiceNotes(listEl) {
  if (!listEl) return;
  listEl.querySelectorAll('.ai-voice-note-pill').forEach(pill => {
    const audioEl = pill.querySelector('audio.ai-voice-audio');
    const durBadge = pill.querySelector('.ai-voice-duration');
    if (!audioEl) return;
    const rawUrl = audioEl.getAttribute('src') || '';
    if (!rawUrl) return;

    const applyDurationText = (sec) => {
      if (durBadge && sec > 0) {
        durBadge.textContent = formatVoiceDuration(sec);
      }
    };

    const known = getKnownVoiceDuration(rawUrl);
    if (known > 0) applyDurationText(known);

    const checkElDuration = () => {
      if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
        const d = Math.max(1, Math.round(audioEl.duration));
        saveKnownVoiceDuration(rawUrl, d);
        applyDurationText(d);
      }
    };
    audioEl.addEventListener('loadedmetadata', checkElDuration);
    audioEl.addEventListener('durationchange', checkElDuration);

    resolveVoiceNoteDuration(rawUrl).then(sec => {
      if (sec > 0) applyDurationText(sec);
    });
  });
}

function formatFileSize(bytes) {
  if (!bytes) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function renderAttachmentPreview() {
  const bar = document.getElementById('ai-chat-attachment-preview');
  if (!bar) return;
  if (!pendingAttachment) {
    bar.style.display = 'none';
    return;
  }
  bar.style.display = 'flex';
  const thumb = document.getElementById('ai-attachment-thumb');
  const nameEl = document.getElementById('ai-attachment-name');
  const sizeEl = document.getElementById('ai-attachment-size');
  if (nameEl) nameEl.textContent = pendingAttachment.filename || 'Attachment';
  if (sizeEl) sizeEl.textContent = formatFileSize(pendingAttachment.size);
  if (thumb) {
    if (pendingAttachment.isImage && pendingAttachment.dataUrl) {
      thumb.innerHTML = `<img src="${pendingAttachment.dataUrl}" style="width:100%;height:100%;object-fit:cover;" />`;
    } else {
      thumb.innerHTML = `<span class="material-symbols-outlined" style="font-size:22px;color:var(--wa-info, #53bdeb);">description</span>`;
    }
  }
}

function clearAttachmentPreview() {
  pendingAttachment = null;
  const bar = document.getElementById('ai-chat-attachment-preview');
  if (bar) bar.style.display = 'none';
  const fileImg = document.getElementById('ai-file-image');
  if (fileImg) fileImg.value = '';
  const fileDoc = document.getElementById('ai-file-doc');
  if (fileDoc) fileDoc.value = '';
}

function formatRecTimer(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
}

async function startVoiceRecording() {
  if (mediaRecorder && mediaRecorder.state === 'recording') return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      }
    });
    recordedAudioChunks = [];
    recordingSeconds = 0;
    recordingStartTime = Date.now();

    let mimeType = 'audio/webm;codecs=opus';
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported(mimeType)) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')) {
        mimeType = 'audio/ogg;codecs=opus';
      } else if (window.MediaRecorder && MediaRecorder.isTypeSupported('audio/mp4')) {
        mimeType = 'audio/mp4';
      } else {
        mimeType = '';
      }
    }

    // 16 kbps opus is still clear over WhatsApp but keeps a minute under ~120 KB,
    // which survives even a bridge that has not been restarted onto the larger
    // body limit.
    const recorderOptions = { audioBitsPerSecond: 16000 };
    if (mimeType) recorderOptions.mimeType = mimeType;
    mediaRecorder = new MediaRecorder(stream, recorderOptions);
    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) recordedAudioChunks.push(e.data);
    };

    mediaRecorder.start(100);

    const inputWrap = document.getElementById('ai-input-container');
    const recWrap = document.getElementById('ai-recording-container');
    const micBtn = document.getElementById('btn-mic-voice-record');
    if (inputWrap) inputWrap.style.display = 'none';
    if (recWrap) recWrap.style.display = 'flex';
    if (micBtn) {
      micBtn.style.color = 'var(--wa-danger, #ef4444)';
      micBtn.style.background = 'rgba(239,68,68,0.18)';
    }

    const timerEl = document.getElementById('ai-recording-timer');
    if (timerEl) timerEl.textContent = '00:00';

    clearInterval(recordingInterval);
    recordingInterval = setInterval(() => {
      recordingSeconds++;
      if (timerEl) timerEl.textContent = formatRecTimer(recordingSeconds);
    }, 1000);
  } catch (err) {
    console.error('Microphone access failed:', err);
    localStorage.removeItem('rms_mic_allowed');
    showToast('Microphone access required to record voice notes: ' + (err.message || 'Permission denied'), 'warning');
  }
}

function stopVoiceRecording(discard = false) {
  return new Promise((resolve) => {
    clearInterval(recordingInterval);
    const inputWrap = document.getElementById('ai-input-container');
    const recWrap = document.getElementById('ai-recording-container');
    const micBtn = document.getElementById('btn-mic-voice-record');
    if (inputWrap) inputWrap.style.display = 'flex';
    if (recWrap) recWrap.style.display = 'none';
    if (micBtn) {
      micBtn.style.color = 'var(--wa-accent, #00a884)';
      micBtn.style.background = 'var(--wa-surface-2, #2a3942)';
    }

    if (!mediaRecorder || mediaRecorder.state === 'inactive') {
      mediaRecorder = null;
      recordedAudioChunks = [];
      resolve(null);
      return;
    }

    mediaRecorder.onstop = () => {
      try {
        const tracks = mediaRecorder?.stream?.getTracks() || [];
        tracks.forEach(t => t.stop());
      } catch (_) { }

      if (discard || recordedAudioChunks.length === 0) {
        mediaRecorder = null;
        recordedAudioChunks = [];
        resolve(null);
        return;
      }

      const elapsedSec = recordingStartTime ? Math.max(1, Math.round((Date.now() - recordingStartTime) / 1000)) : 0;
      const finalDuration = Math.max(1, elapsedSec, recordingSeconds || 1);
      recordingStartTime = 0;

      const mime = mediaRecorder.mimeType || 'audio/ogg';
      const blob = new Blob(recordedAudioChunks, { type: mime });
      recordedAudioChunks = [];
      mediaRecorder = null;

      const reader = new FileReader();
      reader.onloadend = () => {
        const base64 = (reader.result || '').split(',')[1];
        resolve({
          mimetype: mime,
          base64,
          filename: 'voice_note.ogg',
          duration: finalDuration
        });
      };
      reader.readAsDataURL(blob);
    };

    try {
      mediaRecorder.stop();
    } catch (_) {
      resolve(null);
    }
  });
}

// WhatsApp media travels through the bridge as base64 JSON. Older packaged
// bridges still have Express's default 100 KB body limit, so a screenshot from
// a phone (easily 200 KB - 2 MB) was rejected with HTTP 413 before WhatsApp ever
// saw it. The server also re-encodes oversized images, but doing it here first
// keeps the request small on slow shop Wi-Fi and makes the attachment preview
// show exactly what will be sent.
const IMAGE_UPLOAD_TARGET_BYTES = 64 * 1024;
const IMAGE_UPLOAD_MAX_DIMENSION = 1400;

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(reader.result || '');
    reader.onerror = () => reject(reader.error || new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Unsupported image format'));
    };
    img.src = url;
  });
}

function inferAttachmentMime(file) {
  let mime = file.type || '';
  const lowerName = (file.name || '').toLowerCase();
  if (!mime || mime === 'application/octet-stream') {
    if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) mime = 'image/jpeg';
    else if (lowerName.endsWith('.png')) mime = 'image/png';
    else if (lowerName.endsWith('.webp')) mime = 'image/webp';
    else if (lowerName.endsWith('.gif')) mime = 'image/gif';
    else if (lowerName.endsWith('.pdf')) mime = 'application/pdf';
    else if (lowerName.endsWith('.doc')) mime = 'application/msword';
    else if (lowerName.endsWith('.docx')) mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    else if (lowerName.endsWith('.xls')) mime = 'application/vnd.ms-excel';
    else if (lowerName.endsWith('.xlsx')) mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    else if (lowerName.endsWith('.csv')) mime = 'text/csv';
    else if (lowerName.endsWith('.txt')) mime = 'text/plain';
    else mime = 'application/octet-stream';
  }
  return mime;
}

async function compressImageForWhatsApp(file) {
  if (!file || !String(file.type || '').startsWith('image/') || file.type === 'image/gif') {
    return null;
  }

  let loaded;
  try {
    loaded = await loadImageFile(file);
  } catch (_) {
    return null;
  }

  const { img, url } = loaded;
  try {
    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) return null;

    const longest = Math.max(srcW, srcH);
    const scale = longest > IMAGE_UPLOAD_MAX_DIMENSION
      ? IMAGE_UPLOAD_MAX_DIMENSION / longest
      : 1;
    let dstW = Math.max(1, Math.round(srcW * scale));
    let dstH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    let quality = 0.82;
    let lastDataUrl = '';
    let lastBase64 = '';
    let lastSize = Infinity;

    for (let attempt = 0; attempt < 10; attempt++) {
      canvas.width = dstW;
      canvas.height = dstH;
      // Transparent PNG receipts must not turn black when flattened to JPEG.
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, dstW, dstH);
      ctx.drawImage(img, 0, 0, dstW, dstH);

      lastDataUrl = canvas.toDataURL('image/jpeg', quality);
      lastBase64 = (lastDataUrl.split(',')[1] || '');
      lastSize = Math.ceil(lastBase64.length * 3 / 4);
      if (lastSize <= IMAGE_UPLOAD_TARGET_BYTES) {
        const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
        return {
          mimetype: 'image/jpeg',
          base64: lastBase64,
          dataUrl: lastDataUrl,
          size: lastSize,
          filename: base + '.jpg'
        };
      }

      if (quality > 0.52) {
        quality -= 0.08;
      } else {
        dstW = Math.max(1, Math.round(dstW * 0.82));
        dstH = Math.max(1, Math.round(dstH * 0.82));
        if (dstW < 640 && dstH < 640) break;
      }
    }

    // If even the smallest useful JPEG is larger than the target, still prefer
    // it over the original: it is the smallest version we can produce.
    if (lastBase64 && lastSize < file.size) {
      const base = (file.name || 'photo').replace(/\.[^.]+$/, '');
      return {
        mimetype: 'image/jpeg',
        base64: lastBase64,
        dataUrl: lastDataUrl,
        size: lastSize,
        filename: base + '.jpg'
      };
    }
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function handleFileSelection(file) {
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) {
    showToast('File is too large. Max 25MB.', 'warning');
    return;
  }

  const inferredMime = inferAttachmentMime(file);
  const isImg = inferredMime.startsWith('image/');
  let uploadMime = inferredMime;
  let base64 = '';
  let dataUrl = '';
  let uploadName = file.name;
  let uploadSize = file.size;

  if (isImg && file.size > IMAGE_UPLOAD_TARGET_BYTES) {
    const compressed = await compressImageForWhatsApp(file);
    if (compressed) {
      uploadMime = compressed.mimetype;
      base64 = compressed.base64;
      dataUrl = compressed.dataUrl;
      uploadName = compressed.filename;
      uploadSize = compressed.size;
    }
  }

  if (!base64) {
    try {
      dataUrl = await readFileAsDataUrl(file);
      base64 = (dataUrl || '').split(',')[1] || '';
      if (!base64) {
        showToast('Could not read that file. Please try again.', 'warning');
        return;
      }
    } catch (err) {
      showToast(err?.message || 'Could not read that file. Please try again.', 'warning');
      return;
    }
  }

  pendingAttachment = {
    mimetype: uploadMime,
    base64,
    filename: uploadName,
    size: uploadSize,
    isImage: isImg,
    dataUrl
  };
  renderAttachmentPreview();
}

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

/**
 * Escape text for HTML. A WhatsApp profile name is typed by a stranger, so it
 * must never be injected into the staff screen as markup.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * How a conversation is labelled for staff: the customer's name AND their real
 * phone number. Chats from newer WhatsApp accounts are keyed by an opaque
 * identifier that merely looks like a very long phone number, so `c.phone` is
 * never shown as a number - `display_phone` is, and only when WhatsApp has
 * actually revealed it.
 */
function conversationIdentity(c) {
  const rawName = (c.customer_name || '').trim();
  const rawPhone = (c.phone || '').trim();
  const isLidOrOdd = !rawPhone || rawPhone.length > 13 || rawPhone.toLowerCase() === 'status' || isNaN(rawPhone);

  const hasName = rawName !== '' && rawName !== rawPhone && !rawName.toLowerCase().includes('status');

  let num = (c.display_phone || '').trim();
  if (!num && c.real_phone && !isNaN(c.real_phone) && c.real_phone.length <= 13) {
    num = '+' + c.real_phone.replace(/^\+/, '');
  }
  if (!num && !isLidOrOdd) {
    num = '+' + rawPhone.replace(/^\+/, '');
  }

  let title = 'WhatsApp Guest';
  if (hasName && num) {
    title = rawName + ' (' + num + ')';
  } else if (hasName) {
    title = rawName;
  } else if (num) {
    title = num;
  }

  return {
    hasName,
    name: rawName,
    number: num,
    title,
    numberLabel: num || (hasName ? 'Number not shared' : ''),
  };
}

/** Forget per-conversation state when the operator opens a different chat. */
function resetTranscriptState() {
  renderedMsgIds = new Set();
  highlightedMsgIds = new Set();
  transcriptPrimed = false;
  lastRenderedMsgsSig = '';
  unseenVisibleSince = new Map();
  waPendingReply = null;
  waMultiSelectMode = false;
  waSelectedMsgIds.clear();
  waContextOverlayOpen = false;
  const rBar = document.getElementById('ai-reply-preview-bar');
  if (rBar) rBar.style.display = 'none';
  const mBar = document.getElementById('ai-multiselect-bar');
  if (mBar) mBar.style.display = 'none';
  ['wa-msg-context-overlay', 'wa-delete-scope-modal', 'wa-edit-msg-modal', 'wa-info-msg-modal', 'wa-forward-modal', 'wa-call-handoff-modal', 'wa-disconnect-confirm-modal'].forEach(id => {
    const node = document.getElementById(id);
    if (node) node.remove();
  });
  stopUnseenTicker();
}

function stopScrollPin() {
  scrollPinGeneration++;
  if (activeScrollCleanup) {
    try { activeScrollCleanup(); } catch (_) { }
    activeScrollCleanup = null;
  }
}

function updateScrollBottomButton(listEl) {
  const btn = document.getElementById('btn-chat-scroll-bottom');
  if (!btn || !listEl) return;
  const distFromBottom = listEl.scrollHeight - listEl.clientHeight - listEl.scrollTop;
  const hasMsgs = !!listEl.querySelector('.ai-msg-wrap');
  const visible = hasMsgs && distFromBottom > 140;
  btn.style.display = visible ? 'flex' : 'none';
  if (!visible) {
    pendingScrollUnreadCount = 0;
  }
  let pill = btn.querySelector('.ai-scroll-unread-pill');
  if (pendingScrollUnreadCount > 0 && visible) {
    if (!pill) {
      pill = document.createElement('span');
      pill.className = 'ai-scroll-unread-pill';
      pill.style.cssText = 'position:absolute;top:-7px;right:-4px;min-width:19px;height:19px;padding:0 5px;border-radius:999px;background:var(--wa-accent, #00a884);color:var(--wa-on-accent, #111b21);font-size:10.5px;font-weight:800;display:inline-flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,0.35);';
      btn.appendChild(pill);
    }
    pill.textContent = String(pendingScrollUnreadCount > 99 ? '99+' : pendingScrollUnreadCount);
    pill.style.display = 'inline-flex';
  } else if (pill) {
    pill.style.display = 'none';
  }
}

function scrollChatToBottom(listEl, { trackLateLoads = false } = {}) {
  if (!listEl) return;
  stopScrollPin();
  const gen = scrollPinGeneration;

  let cancelled = false;
  const jump = () => {
    if (cancelled || gen !== scrollPinGeneration || !listEl.isConnected) return;
    if (waInChatSearchOpen && waInChatSearchQuery.trim() !== '') return;
    listEl.scrollTop = listEl.scrollHeight;
    updateScrollBottomButton(listEl);
  };

  jump();
  requestAnimationFrame(() => {
    jump();
    requestAnimationFrame(jump);
  });

  if (!trackLateLoads) return;

  const timers = [];
  const abortPin = () => {
    cancelled = true;
    cleanup();
  };

  const onWheel = (e) => {
    if (e.deltaY < -4) abortPin();
  };
  const onTouchOrPointer = () => {
    // Allow immediate user manual scrolling to cancel auto-pin
    abortPin();
  };

  const ro = (typeof ResizeObserver !== 'undefined')
    ? new ResizeObserver(() => jump())
    : null;
  if (ro) {
    try { ro.observe(listEl); } catch (_) { }
  }

  const mediaListeners = [];
  listEl.querySelectorAll('img').forEach(img => {
    if (!img.complete) {
      const h = () => jump();
      img.addEventListener('load', h, { once: true });
      img.addEventListener('error', h, { once: true });
      mediaListeners.push([img, 'load', h], [img, 'error', h]);
    }
  });
  listEl.querySelectorAll('video, audio').forEach(el => {
    const h = () => jump();
    el.addEventListener('loadedmetadata', h, { once: true });
    mediaListeners.push([el, 'loadedmetadata', h]);
  });

  listEl.addEventListener('wheel', onWheel, { passive: true });
  listEl.addEventListener('touchstart', onTouchOrPointer, { passive: true });
  listEl.addEventListener('pointerdown', onTouchOrPointer, { passive: true });

  timers.push(setTimeout(jump, 60));
  timers.push(setTimeout(jump, 220));
  timers.push(setTimeout(jump, 600));
  timers.push(setTimeout(() => cleanup(), 1500));

  function cleanup() {
    timers.forEach(t => clearTimeout(t));
    timers.length = 0;
    if (ro) {
      try { ro.disconnect(); } catch (_) { }
    }
    mediaListeners.forEach(([el, evt, fn]) => {
      try { el.removeEventListener(evt, fn); } catch (_) { }
    });
    mediaListeners.length = 0;
    try {
      listEl.removeEventListener('wheel', onWheel);
      listEl.removeEventListener('touchstart', onTouchOrPointer);
      listEl.removeEventListener('pointerdown', onTouchOrPointer);
    } catch (_) { }
    if (activeScrollCleanup === cleanup) {
      activeScrollCleanup = null;
    }
  }

  activeScrollCleanup = cleanup;
}

function isTagOnlyMessageText(rawText, hasMediaUrl) {
  if (!hasMediaUrl) return false;
  return rawText === '[Voice Note]' || rawText === '[Payment Receipt Screenshot]' || rawText.startsWith('[Document:');
}

function countInChatMatches(msgs, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q || !Array.isArray(msgs)) return 0;
  let total = 0;
  const qLen = q.length;
  for (const m of msgs) {
    const rawText = String(m.text || '').trim();
    if (!rawText) continue;
    if (isTagOnlyMessageText(rawText, !!m.media_url)) continue;
    const lower = rawText.toLowerCase();
    let idx = 0;
    while ((idx = lower.indexOf(q, idx)) !== -1) {
      total++;
      idx += qLen;
    }
  }
  return total;
}

function buildHighlightedMessageHtml(rawText, query, activeHitIdx, counter) {
  const text = String(rawText || '');
  const q = String(query || '').trim();
  if (!q) return escapeHtml(text);

  const lower = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const qLen = lowerQ.length;
  let out = '';
  let cursor = 0;
  let pos = lower.indexOf(lowerQ, cursor);
  if (pos === -1) return escapeHtml(text);

  while (pos !== -1) {
    if (pos > cursor) {
      out += escapeHtml(text.slice(cursor, pos));
    }
    const idx = counter.count++;
    const isCurrent = idx === activeHitIdx;
    const matchStr = text.slice(pos, pos + qLen);
    out += '<mark' + (isCurrent ? ' id="ai-chat-active-hit"' : '') +
      ' class="ai-chat-search-hit' + (isCurrent ? ' ai-chat-search-hit--active' : '') +
      '" data-hit-idx="' + idx + '">' + escapeHtml(matchStr) + '</mark>';
    cursor = pos + qLen;
    pos = lower.indexOf(lowerQ, cursor);
  }
  if (cursor < text.length) {
    out += escapeHtml(text.slice(cursor));
  }
  return out;
}

function updateInChatSearchControls() {
  const bar = document.getElementById('ai-chat-search-bar');
  const input = document.getElementById('ai-chat-search-input');
  const countEl = document.getElementById('ai-chat-search-count');
  const prevBtn = document.getElementById('btn-chat-search-prev');
  const nextBtn = document.getElementById('btn-chat-search-next');
  const toggleBtn = document.getElementById('btn-chat-search');

  if (bar) bar.style.display = waInChatSearchOpen ? 'flex' : 'none';
  if (toggleBtn) {
    toggleBtn.style.background = waInChatSearchOpen ? 'rgba(0,168,132,0.18)' : 'var(--wa-surface-2, #2a3942)';
    const icon = toggleBtn.querySelector('.material-symbols-outlined');
    if (icon) icon.style.color = waInChatSearchOpen ? 'var(--wa-accent, #00a884)' : 'var(--wa-text-2, #8696a0)';
  }
  if (input && input.value !== waInChatSearchQuery) {
    input.value = waInChatSearchQuery;
  }

  const hasQuery = waInChatSearchQuery.trim() !== '';
  if (countEl) {
    if (!hasQuery) {
      countEl.textContent = '';
      countEl.style.color = 'var(--wa-text-2, #8696a0)';
    } else if (waInChatTotalHits === 0) {
      countEl.textContent = '0 / 0';
      countEl.style.color = 'var(--wa-red-text, #fca5a5)';
    } else {
      countEl.textContent = `${waInChatMatchIndex + 1} / ${waInChatTotalHits}`;
      countEl.style.color = 'var(--wa-accent, #00a884)';
    }
  }
  const canStep = hasQuery && waInChatTotalHits > 0;
  if (prevBtn) {
    prevBtn.disabled = !canStep;
    prevBtn.style.opacity = canStep ? '1' : '0.4';
  }
  if (nextBtn) {
    nextBtn.disabled = !canStep;
    nextBtn.style.opacity = canStep ? '1' : '0.4';
  }
}

function resetInChatSearchState({ keepBarClosed = true } = {}) {
  waInChatSearchQuery = '';
  waInChatMatchIndex = 0;
  waInChatTotalHits = 0;
  if (keepBarClosed) {
    waInChatSearchOpen = false;
  }
  updateInChatSearchControls();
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
  stopScrollPin();
  if (waChatsSearchTimer) {
    clearTimeout(waChatsSearchTimer);
    waChatsSearchTimer = null;
  }
  if (waBankUnsub) {
    try { waBankUnsub(); } catch (_) { }
    waBankUnsub = null;
  }
  if (waMsgListener) {
    window.removeEventListener('rms:whatsapp_message', waMsgListener);
    waMsgListener = null;
  }
  if (wsOrderChangedListener && typeof ws.off === 'function') {
    ws.off('ORDER_STATUS_CHANGED', wsOrderChangedListener);
    wsOrderChangedListener = null;
  }
  if (attachDocClickListener) {
    document.removeEventListener('click', attachDocClickListener);
    attachDocClickListener = null;
  }
  if (chatSearchKeyListener) {
    document.removeEventListener('keydown', chatSearchKeyListener);
    chatSearchKeyListener = null;
  }
  if (waWakeFocusListener) {
    window.removeEventListener('focus', waWakeFocusListener);
    waWakeFocusListener = null;
  }
  if (waWakeVisibilityListener) {
    document.removeEventListener('visibilitychange', waWakeVisibilityListener);
    waWakeVisibilityListener = null;
  }
  if (waWakeOnlineListener) {
    window.removeEventListener('online', waWakeOnlineListener);
    waWakeOnlineListener = null;
  }
  if (awaitingChargesDocClickCleanup) {
    try { awaitingChargesDocClickCleanup(); } catch (_) { }
    awaitingChargesDocClickCleanup = null;
  }

  // Fresh mount on this screen: ensure the active conversation re-paints cleanly
  // at the newest message (never stuck at top from a previous visit).
  renderedChatPhone = null;
  cachedMsgs = [];
  resetTranscriptState();
  resetInChatSearchState({ keepBarClosed: true });
  resetActiveStagingUI();

  container = el;
  el.innerHTML = `
    <div class="ai-assistant-root" style="display:flex; flex-direction:column; height:100%; width:100%; min-height:0; flex:1; overflow:hidden; box-sizing:border-box;">
      <!-- Top Header -->
      <div class="ai-hub-topbar" style="display:flex; justify-content:space-between; align-items:center; padding:12px 24px 10px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface); flex-shrink:0;">
        <div class="ai-hub-topbar__left" style="display:flex; align-items:center; gap:12px; min-width:0;">
          <span class="material-symbols-outlined ai-hub-topbar__icon" style="color:var(--wa-accent, #00a884); font-size:28px; flex-shrink:0;">chat</span>
          <div style="min-width:0;">
            <div class="ai-hub-topbar__title-row" style="display:flex; align-items:center; gap:8px;">
              <h1 class="text-headline-sm ai-hub-topbar__title" style="font-weight:800; color:var(--color-on-surface); margin:0;">AI Assistant &amp; WhatsApp Hub</h1>
              <span class="chip pos-nodot-chip ai-hub-topbar__transfer" style="font-size:10px; padding:2px 8px; background:rgba(0,168,132,0.15); color:var(--wa-accent, #00a884); font-weight:700; border-radius:12px; border:none; display:inline-flex; align-items:center; gap:4px; white-space:nowrap;">
                <span class="material-symbols-outlined" style="font-size:13px;">payments</span> Transfer Only
              </span>
            </div>
            <div class="text-label-md text-on-surface-variant ai-hub-topbar__sub" style="font-weight:600; font-size:11px;">Dedicated Online Fulfillment Entity · Pre-Paid Orders</div>
          </div>
        </div>
        <div class="ai-hub-topbar__actions" style="display:flex; gap:8px; align-items:center; position:relative; flex-shrink:0;">
          ${getRole() === Roles.SUPERADMIN ? `
          <button id="btn-wa-ai-menu-avail" class="btn btn-secondary btn-sm ai-hub-desktop-action" style="font-size:11.5px; font-weight:700; height:32px; border-radius:8px; display:flex; align-items:center; gap:5px; border:none; background:var(--wa-surface, #202c33); color:var(--wa-amber, #f59e0b);" title="Toggle today's Restaurant &amp; Bar AI menu items">
            <span class="material-symbols-outlined" style="font-size:16px;">restaurant_menu</span> AI Menu
          </button>
          ` : ''}
          <div id="wa-bank-pill" class="ai-hub-desktop-action" style="display:flex; align-items:center; gap:6px; background:var(--wa-surface, #202c33); border:none; border-radius:8px; padding:4px 10px; font-size:11.5px; font-weight:600; color:var(--wa-text, #e9edef); cursor:pointer;" title="Click to view/edit WhatsApp pre-bill bank account in Settings">
            <span class="material-symbols-outlined" style="font-size:16px; color:var(--wa-accent, #00a884);">account_balance</span>
            <span id="wa-bank-pill-text">Bank: Loading...</span>
          </div>
          <button id="btn-wa-zreport" class="btn btn-secondary btn-sm ai-hub-desktop-action" style="font-size:11px; font-weight:700; height:32px; border-radius:8px; display:flex; align-items:center; gap:5px; border:none; color:var(--wa-accent, #00a884);" title="Generate WhatsApp Shift &amp; End-of-Day Z-Report">
            <span class="material-symbols-outlined" style="font-size:16px;">receipt_long</span> Digital Z-Report
          </button>
          <span id="wa-connection-pill" class="text-body-sm" style="display:none; font-weight:700; font-size:12px; padding:3px 10px; border-radius:99px; background:rgba(0,168,132,0.1); border:none;"></span>
          <button type="button" id="btn-ai-mobile-menu" class="btn btn-secondary btn-sm ai-hub-more-btn" title="WhatsApp &amp; Hub Options" aria-label="WhatsApp Options" style="border:none; width:34px; height:34px; padding:0; border-radius:8px; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0;">
            <span class="material-symbols-outlined" style="font-size:20px;">more_vert</span>
          </button>
          <div id="ai-mobile-hub-menu" class="ai-mobile-hub-menu" style="display:none; position:absolute; top:42px; right:0; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:12px; padding:6px; min-width:228px; z-index:200; box-shadow:var(--wa-menu-shadow, 0 8px 24px rgba(0,0,0,0.5)); flex-direction:column; gap:2px;">
            <button type="button" id="btn-wa-sound-toggle" class="ai-mobile-hub-menu__item" title="Toggle sound for incoming WhatsApp messages &amp; calls">
              <span class="material-symbols-outlined" id="wa-sound-icon" style="font-size:18px; color:var(--wa-accent, #00a884);">volume_up</span>
              <span id="wa-sound-label">Message Sound: On</span>
            </button>
            <button type="button" id="btn-wa-vibrate-toggle" class="ai-mobile-hub-menu__item" title="Toggle vibration for incoming WhatsApp messages &amp; calls">
              <span class="material-symbols-outlined" id="wa-vibrate-icon" style="font-size:18px; color:var(--wa-accent, #00a884);">vibration</span>
              <span id="wa-vibrate-label">Vibrate Alerts: On</span>
            </button>
            <button type="button" id="mob-menu-bank" class="ai-mobile-hub-menu__item ai-hub-mobile-only-item">
              <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-accent, #00a884);">account_balance</span>
              <span id="mob-wa-bank-text" style="flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">Bank: Loading...</span>
            </button>
            <button type="button" id="mob-menu-zreport" class="ai-mobile-hub-menu__item ai-hub-mobile-only-item">
              <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-accent, #00a884);">receipt_long</span>
              <span>Digital Z-Report</span>
            </button>
            ${getRole() === Roles.SUPERADMIN ? `
            <button type="button" id="mob-menu-ai-menu-avail" class="ai-mobile-hub-menu__item ai-hub-mobile-only-item">
              <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-amber, #f59e0b);">restaurant_menu</span>
              <span>AI Daily Menu</span>
            </button>
            ` : ''}
            <button type="button" id="btn-reconnect-wa" class="ai-mobile-hub-menu__item">
              <span class="material-symbols-outlined" style="font-size:18px;">qr_code_scanner</span>
              <span id="mob-menu-reconnect-label">Reconnect WhatsApp</span>
            </button>
            <button type="button" id="btn-disconnect-wa" class="ai-mobile-hub-menu__item ai-mobile-hub-menu__item--danger" style="display:none;">
              <span class="material-symbols-outlined" style="font-size:18px;">link_off</span>
              <span>Disconnect WhatsApp</span>
            </button>
          </div>
        </div>
      </div>

      <!-- QR Code Modal (Hidden by default) -->
      <div id="wa-qr-modal" style="display:none; position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.65); backdrop-filter:blur(4px); z-index:1000; align-items:center; justify-content:center;">
        <div style="zoom:var(--ui-font-scale, 1); background:var(--wa-bg, #111b21); border:1px solid var(--wa-divider, #222d34); padding:24px; border-radius:16px; text-align:center; max-width:400px; width:90%; box-shadow:0 12px 32px rgba(0,0,0,0.5);">
          <h2 class="text-heading-md" style="margin-bottom:16px; color:var(--wa-text, #e9edef); font-weight:700;">WhatsApp Login</h2>
          <div id="wa-qr-container" style="min-height:250px; display:flex; align-items:center; justify-content:center;">
             <div class="spinner"></div>
          </div>
          <p id="wa-qr-status" style="margin-top:16px; color:var(--wa-text-2, #8696a0); font-size:13px;"></p>
          <button id="btn-close-wa-modal" class="btn btn-primary" style="margin-top:16px; width:100%; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); font-weight:700; border-radius:10px;">Close</button>
        </div>
      </div>

      <!-- Right-Side Chat Actions Modal (placed outside zoomed split container so fixed overlay covers full viewport) -->
      <div id="ai-chat-actions-modal" class="ai-chat-actions-modal" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.42); backdrop-filter:blur(2px); z-index:9990; justify-content:flex-end; align-items:flex-start; padding:62px 14px 16px;">
        <div class="ai-chat-actions-sheet" style="zoom:var(--ui-font-scale, 1); width:min(260px, 82vw); background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:14px; padding:8px; box-shadow:0 14px 36px rgba(0,0,0,0.5); display:flex; flex-direction:column; gap:2px;">
          <div style="display:flex; align-items:center; justify-content:space-between; padding:6px 10px 8px; border-bottom:1px solid var(--wa-divider, #222d34); margin-bottom:4px;">
            <span style="font-size:12px; font-weight:700; color:var(--wa-text-2, #8696a0); text-transform:uppercase; letter-spacing:0.04em;">Chat Options</span>
            <button type="button" id="btn-close-chat-actions-modal" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; font-size:15px; line-height:1; padding:2px 4px;">✕</button>
          </div>
          <button type="button" id="chat-act-voice-call" class="ai-mobile-hub-menu__item">
            <span class="material-symbols-outlined" style="font-size:19px; color:var(--wa-accent, #00a884);">call</span>
            <span>Voice Call</span>
          </button>
          <button type="button" id="chat-act-video-call" class="ai-mobile-hub-menu__item">
            <span class="material-symbols-outlined" style="font-size:19px; color:var(--wa-accent, #00a884);">videocam</span>
            <span>Video Call</span>
          </button>
          <button type="button" id="chat-act-search" class="ai-mobile-hub-menu__item">
            <span class="material-symbols-outlined" style="font-size:19px; color:var(--wa-text-2, #8696a0);">search</span>
            <span>Search in Chat</span>
          </button>
          <div style="height:1px; background:var(--wa-divider, #222d34); margin:4px 6px;"></div>
          <button type="button" id="btn-clear-convo" class="ai-mobile-hub-menu__item ai-mobile-hub-menu__item--danger">
            <span class="material-symbols-outlined" style="font-size:19px; color:var(--wa-danger, #ef4444);">delete_sweep</span>
            <span>Clear Chat</span>
          </button>
        </div>
      </div>

      <!-- Main Full-Height Chat Workspace -->
      <div id="ai-assistant-split-container" style="display:flex; gap:0; padding:14px 24px 20px; flex:1; min-height:0; height:calc(100% - 64px); box-sizing:border-box; overflow:hidden;">
        <!-- Conversations List (WhatsApp styled sidebar) -->
        <div id="ai-conversations-sidebar" style="flex:0 0 350px; width:350px; min-width:280px; background:var(--wa-bg, #111b21); border-radius:12px; border:1px solid var(--wa-divider, #222d34); display:flex; flex-direction:column; overflow:hidden; box-shadow:var(--wa-panel-shadow, 0 4px 20px rgba(0,0,0,0.3));">
          <!-- Top Tab Switcher: Chats vs Pending Bills -->
          <div style="padding:10px 12px; border-bottom:1px solid var(--wa-divider, #222d34); background:var(--wa-surface, #202c33); display:flex; align-items:center; justify-content:space-between; flex-shrink:0; gap:8px;">
            <div style="display:flex; gap:4px; background:var(--wa-bg, #111b21); padding:3px; border-radius:8px; border:none; flex:1;">
              <button type="button" id="tab-btn-chats" class="wa-sidebar-tab wa-sidebar-tab--active" style="flex:1; padding:6px 8px; border:none; border-radius:6px; font-size:12px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:5px; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); transition:all 0.15s;">
                <span class="material-symbols-outlined" style="font-size:16px;">chat</span> Chats
                <span id="wa-chats-count-badge" style="font-size:10px; background:var(--wa-tab-badge-active-bg, rgba(0,0,0,0.25)); padding:1px 6px; border-radius:10px;">0</span>
              </button>
              <button type="button" id="tab-btn-bills" class="wa-sidebar-tab" style="flex:1; padding:6px 8px; border:none; border-radius:6px; font-size:12px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:5px; background:transparent; color:var(--wa-text-2, #8696a0); transition:all 0.15s; position:relative;">
                <span class="material-symbols-outlined" style="font-size:16px;">receipt_long</span> Pending Bills
                <span id="wa-bills-count-badge" style="font-size:10px; background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); padding:1px 6px; border-radius:10px;">0</span>
                <span id="wa-bills-pulse-dot" style="display:none; position:absolute; top:4px; right:4px; width:8px; height:8px; border-radius:50%; background:var(--wa-amber, #F59E0B);"></span>
              </button>
            </div>
          </div>
          <!-- Tab 1: Conversations List + General Search -->
          <div id="ai-chats-panel" style="flex:1; display:flex; flex-direction:column; min-height:0; overflow:hidden; background:var(--wa-bg, #111b21);">
            <!-- Search Chats Input -->
            <div style="padding:8px 10px; border-bottom:1px solid var(--wa-divider, #222d34); background:var(--wa-bg, #111b21); flex-shrink:0;">
              <div style="display:flex; align-items:center; background:var(--wa-surface, #202c33); border:none; border-radius:8px; padding:0 8px; height:34px; gap:6px;">
                <span class="material-symbols-outlined" style="color:var(--wa-text-2, #8696a0); font-size:17px; flex-shrink:0;">search</span>
                <input type="text" id="wa-chats-search-input" value="${escapeHtml(waChatsSearch)}" placeholder="Search chats, phone, order# or messages..." style="flex:1; min-width:0; background:transparent; border:none; outline:none; color:var(--wa-text, #e9edef); font-size:12.5px; user-select:text !important;" />
                <button type="button" id="btn-clear-chats-search" title="Clear search" style="display:${waChatsSearch ? 'flex' : 'none'}; background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; padding:2px; align-items:center; justify-content:center; flex-shrink:0;">
                  <span class="material-symbols-outlined" style="font-size:16px;">close</span>
                </button>
              </div>
            </div>
            <div id="ai-conversation-list" style="flex:1; min-height:0; overflow-y:auto; background:var(--wa-bg, #111b21);">
              <!-- Loaded dynamically -->
            </div>
          </div>
          <!-- Tab 2: WhatsApp Entity Pending Bills Panel -->
          <div id="ai-pending-bills-panel" style="display:none; flex:1; flex-direction:column; min-height:0; overflow:hidden; background:var(--wa-bg, #111b21);">
            <!-- Filter Pills Bar -->
            <div id="wa-bills-filter-bar" style="padding:8px 10px; background:var(--wa-card, #182229); border-bottom:1px solid var(--wa-divider, #222d34); display:flex; align-items:center; gap:6px; overflow-x:auto; flex-shrink:0; width:100%; box-sizing:border-box;">
              <button type="button" class="wa-bill-filter-chip wa-bill-filter-chip--active" data-filter="all" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:none; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>All</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:var(--wa-badge-bg, rgba(17,27,33,0.75)); color:var(--wa-badge-text, #e9edef);"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="needs_fee" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:none; background:var(--wa-surface, #202c33); color:var(--wa-amber, #F59E0B); cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>Needs Fee</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(245,158,11,0.22); color:var(--wa-amber, #F59E0B);"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="awaiting_payment" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:none; background:var(--wa-surface, #202c33); color:var(--wa-info, #53bdeb); cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>Awaiting Pay</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(83,189,235,0.2); color:var(--wa-info, #53bdeb);"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="receipt_uploaded" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:none; background:var(--wa-surface, #202c33); color:var(--wa-accent, #00a884); cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>Verify Receipt</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(0,168,132,0.22); color:var(--wa-accent, #00a884);"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="confirmed" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:none; background:var(--wa-surface, #202c33); color:var(--wa-purple, #a855f7); cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>In Kitchen</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(168,85,247,0.22); color:var(--wa-purple, #c084fc);"></span>
              </button>
            </div>
            <!-- Search Bills Input -->
            <div style="padding:8px 10px; border-bottom:1px solid var(--wa-divider, #222d34); background:var(--wa-bg, #111b21);">
              <div style="display:flex; align-items:center; background:var(--wa-surface, #202c33); border:none; border-radius:8px; padding:0 8px; height:32px; gap:6px;">
                <span class="material-symbols-outlined" style="color:var(--wa-text-2, #8696a0); font-size:16px; flex-shrink:0;">search</span>
                <input type="text" id="wa-bills-search-input" value="${escapeHtml(waBillsSearch)}" placeholder="Search bills by order#, customer, phone..." style="flex:1; min-width:0; background:transparent; border:none; outline:none; color:var(--wa-text, #e9edef); font-size:12px; user-select:text !important;" />
                <button type="button" id="btn-clear-bills-search" title="Clear search" style="display:${waBillsSearch ? 'flex' : 'none'}; background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; padding:2px; align-items:center; justify-content:center; flex-shrink:0;">
                  <span class="material-symbols-outlined" style="font-size:15px;">close</span>
                </button>
              </div>
            </div>
            <!-- Bills Cards List -->
            <div id="ai-pending-bills-list" style="flex:1; overflow-y:auto; padding:8px 10px; display:flex; flex-direction:column; gap:8px;">
              <!-- Populated dynamically -->
            </div>
          </div>
        </div>

        <!-- Draggable Resizer Edge -->
        <div id="ai-pane-resizer" class="ai-pane-resizer" role="separator" aria-orientation="vertical" title="Drag to resize Conversations / Chat panes (Double-click to reset)" style="margin:0 4px;">
          <div class="ai-pane-resizer__handle"></div>
        </div>

        <!-- Active Chat Area (WhatsApp styled conversation pane) -->
        <div id="ai-chat-main-panel" style="flex:1; min-width:320px; background:var(--wa-chat-bg, #0b141a); border-radius:12px; border:1px solid var(--wa-divider, #222d34); display:flex; flex-direction:column; overflow:hidden; box-shadow:var(--wa-panel-shadow, 0 4px 20px rgba(0,0,0,0.3));">
          <!-- Chat Header -->
          <div id="ai-conversation-header" style="padding:12px 18px; border-bottom:1px solid var(--wa-divider, #222d34); background:var(--wa-surface, #202c33); display:flex; justify-content:space-between; align-items:center; gap:8px; flex-shrink:0;">
            <div class="ai-convo-header__left" style="display:flex; align-items:center; gap:10px; min-width:0; flex:1;">
              <button type="button" id="btn-ai-mobile-back" class="ai-mobile-back-btn" title="Back to conversations" aria-label="Back to conversations" style="display:none; width:34px; height:34px; border-radius:8px; background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); border:none; padding:0; align-items:center; justify-content:center; flex-shrink:0; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:20px;">arrow_back</span>
              </button>
              <div id="ai-convo-header-avatar" style="width:38px; height:38px; border-radius:50%; background:var(--wa-surface-2, #2a3942); display:flex; align-items:center; justify-content:center; color:var(--wa-text-2, #8696a0); flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:22px;">person</span>
              </div>
              <div style="min-width:0; flex:1;">
                <h2 id="ai-convo-header-title" style="font-size:15px; font-weight:600; color:var(--wa-text, #e9edef); margin:0; line-height:1.2; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Select a conversation</h2>
                <div id="ai-convo-header-sub" style="font-size:12px; color:var(--wa-text-2, #8696a0); margin-top:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">WhatsApp Customer</div>
              </div>
            </div>
            <div id="ai-handling-controls" style="display:none; gap:6px; align-items:center; flex-shrink:0; position:relative;">
              <button type="button" id="btn-chat-call-voice" class="btn btn-sm ai-call-btn" title="WhatsApp Voice Call" aria-label="WhatsApp Voice Call" style="background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); border:none; border-radius:8px; height:32px; width:34px; padding:0; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-accent, #00a884);">call</span>
              </button>
              <button type="button" id="btn-chat-call-video" class="btn btn-sm ai-call-btn" title="WhatsApp Video Call" aria-label="WhatsApp Video Call" style="background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); border:none; border-radius:8px; height:32px; width:34px; padding:0; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-accent, #00a884);">videocam</span>
              </button>
              <button type="button" id="btn-chat-search" class="btn btn-sm ai-chat-desktop-btn" title="Search in this chat (Ctrl+F)" style="background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); border:none; font-size:12px; font-weight:600; border-radius:8px; height:32px; width:34px; padding:0; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-text-2, #8696a0);">search</span>
              </button>
              <button id="btn-takeover" class="btn btn-sm ai-takeover-pill" title="Take over chat manually from AI" aria-label="Take Over" style="background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); border:none; font-size:12px; font-weight:600; border-radius:8px; height:32px; padding:0 12px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-amber, #f59e0b);">support_agent</span><span class="ai-btn-label"> Take Over</span>
              </button>
              <button id="btn-return-ai" class="btn btn-sm ai-takeover-pill" title="Return conversation to AI Assistant" aria-label="Return to AI" style="background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); border:none; font-size:12px; font-weight:700; border-radius:8px; height:32px; padding:0 12px; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:18px;">smart_toy</span><span class="ai-btn-label"> Return to AI</span>
              </button>
              <button type="button" id="btn-chat-more-menu" class="btn btn-sm" title="Chat options" aria-label="Chat options" style="background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); border:none; border-radius:8px; height:32px; width:34px; padding:0; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;">
                <span class="material-symbols-outlined" style="font-size:20px;">more_vert</span>
              </button>
            </div>
          </div>

          <!-- Right-Side Chat Actions Modal moved outside split container -->

          <!-- Multi-Select Batch Action Toolbar -->
          <div id="ai-multiselect-bar" style="display:none; align-items:center; justify-content:space-between; gap:10px; padding:8px 14px; background:var(--wa-card, #182229); border-bottom:1px solid var(--wa-accent, #00a884); flex-shrink:0;">
            <div style="display:flex; align-items:center; gap:8px;">
              <button type="button" id="btn-multiselect-cancel" class="btn btn-ghost btn-sm" style="height:28px; padding:0 8px; color:var(--wa-text, #e9edef);">✕</button>
              <span id="ai-multiselect-count" style="font-size:13px; font-weight:700; color:var(--wa-text, #e9edef);">0 selected</span>
            </div>
            <div style="display:flex; align-items:center; gap:8px;">
              <button type="button" id="btn-multiselect-star" class="btn btn-secondary btn-sm" style="height:30px; font-size:12px; display:flex; align-items:center; gap:4px; border:none;">
                <span class="material-symbols-outlined" style="font-size:16px; color:#FFB703;">star</span> Star
              </button>
              <button type="button" id="btn-multiselect-forward" class="btn btn-secondary btn-sm" style="height:30px; font-size:12px; display:flex; align-items:center; gap:4px; border:none;">
                <span class="material-symbols-outlined" style="font-size:16px; color:var(--wa-accent, #00a884);">forward</span> Forward
              </button>
              <button type="button" id="btn-multiselect-delete" class="btn btn-secondary btn-sm" style="height:30px; font-size:12px; display:flex; align-items:center; gap:4px; border:none; color:var(--wa-danger, #ef4444);">
                <span class="material-symbols-outlined" style="font-size:16px;">delete</span> Delete
              </button>
            </div>
          </div>

          <!-- Pinned Message Strip -->
          <div id="ai-pinned-banner" style="display:none; align-items:center; gap:10px; padding:8px 16px; background:var(--wa-surface, #202c33); border-bottom:1px solid var(--wa-divider, #222d34); cursor:pointer; flex-shrink:0;">
            <span class="material-symbols-outlined" style="font-size:17px; color:var(--wa-accent, #00a884); flex-shrink:0;">push_pin</span>
            <div style="flex:1; min-width:0;">
              <div id="ai-pinned-title" style="font-size:11px; font-weight:700; color:var(--wa-accent, #00a884);">Pinned Message</div>
              <div id="ai-pinned-text" style="font-size:12px; color:var(--wa-text, #e9edef); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;"></div>
            </div>
            <button type="button" id="btn-unpin-banner" title="Unpin message" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; padding:4px;">
              <span class="material-symbols-outlined" style="font-size:17px;">close</span>
            </button>
          </div>

          <!-- In-Chat Search Bar (WhatsApp-style) -->
          <div id="ai-chat-search-bar" style="display:none; align-items:center; gap:8px; padding:8px 16px; background:var(--wa-card, #182229); border-bottom:1px solid var(--wa-divider, #222d34); flex-shrink:0;">
            <div style="flex:1; min-width:0; display:flex; align-items:center; gap:6px; background:var(--wa-surface, #202c33); border:none; border-radius:8px; padding:0 10px; height:34px;">
              <span class="material-symbols-outlined" style="font-size:17px; color:var(--wa-accent, #00a884); flex-shrink:0;">search</span>
              <input type="text" id="ai-chat-search-input" placeholder="Search messages in this chat..." style="flex:1; min-width:0; background:transparent; border:none; outline:none; color:var(--wa-text, #e9edef); font-size:12.5px; user-select:text !important;" />
              <span id="ai-chat-search-count" style="font-size:11.5px; font-weight:700; color:var(--wa-text-2, #8696a0); white-space:nowrap; font-variant-numeric:tabular-nums;"></span>
            </div>
            <button type="button" id="btn-chat-search-prev" title="Previous (older) match (Shift+Enter)" style="width:32px; height:32px; border-radius:8px; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); color:var(--wa-text, #e9edef); display:flex; align-items:center; justify-content:center; cursor:pointer; opacity:0.4;" disabled>
              <span class="material-symbols-outlined" style="font-size:18px;">keyboard_arrow_up</span>
            </button>
            <button type="button" id="btn-chat-search-next" title="Next (newer) match (Enter)" style="width:32px; height:32px; border-radius:8px; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); color:var(--wa-text, #e9edef); display:flex; align-items:center; justify-content:center; cursor:pointer; opacity:0.4;" disabled>
              <span class="material-symbols-outlined" style="font-size:18px;">keyboard_arrow_down</span>
            </button>
            <button type="button" id="btn-chat-search-close" title="Close search (Esc)" style="width:32px; height:32px; border-radius:8px; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); color:var(--wa-text-2, #8696a0); display:flex; align-items:center; justify-content:center; cursor:pointer;">
              <span class="material-symbols-outlined" style="font-size:18px;">close</span>
            </button>
          </div>

          <!-- Handover banner: the assistant has asked for a person -->
          <div id="ai-handover-banner" style="display:none; align-items:center; gap:12px; padding:12px 18px;
               background:linear-gradient(90deg, rgba(245,158,11,0.22), rgba(245,158,11,0.08));
               border-bottom:1px solid rgba(245,158,11,0.45); flex-shrink:0;">
            <span class="material-symbols-outlined" style="font-size:24px; color:var(--wa-amber, #F59E0B);">support_agent</span>
            <div style="flex:1; min-width:0;">
              <div style="font-size:13px; font-weight:800; color:var(--wa-amber, #F59E0B); letter-spacing:0.4px; text-transform:uppercase;">
                This guest needs a staff member
              </div>
              <div id="ai-handover-reason" style="font-size:12.5px; color:var(--wa-text, #e9edef); margin-top:2px;"></div>
            </div>
            <button id="btn-got-it" style="background:var(--wa-amber, #F59E0B); color:var(--wa-on-accent, #111b21); border:none; font-size:12px; font-weight:800;
                 border-radius:8px; height:32px; padding:0 14px; cursor:pointer; flex-shrink:0; display:flex; align-items:center; gap:6px;">
              <span class="material-symbols-outlined" style="font-size:16px;">check</span> I've got it
            </button>
          </div>

          <!-- Chat Messages List + Floating Scroll-to-Bottom Button -->
          <div style="position:relative; flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden;">
            <div id="ai-message-list" style="flex:1; min-height:0; overflow-y:auto; padding:16px 20px; display:flex; flex-direction:column; gap:6px; background-color:var(--wa-chat-bg, #0b141a); background-image:radial-gradient(var(--wa-chat-dots, rgba(255,255,255,0.03)) 1px, transparent 1px); background-size:24px 24px;">
              <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; color:var(--wa-text-2, #8696a0); gap:14px; padding:40px; text-align:center;">
                <div style="width:72px; height:72px; border-radius:50%; background:var(--wa-surface, #202c33); display:flex; align-items:center; justify-content:center;">
                  <span class="material-symbols-outlined" style="font-size:38px; color:var(--wa-accent, #00a884);">chat</span>
                </div>
                <h3 style="font-size:18px; color:var(--wa-text, #e9edef); margin:0; font-weight:600;">WhatsApp for UJ Assistant</h3>
                <p style="font-size:13px; max-width:360px; line-height:1.5; margin:0; color:var(--wa-text-2, #8696a0);">Select a chat to view messages or take over handling.</p>
              </div>
            </div>
            <button type="button" id="btn-chat-scroll-bottom" title="Scroll to latest message" style="display:none; position:absolute; right:18px; bottom:14px; width:40px; height:40px; border-radius:50%; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); color:var(--wa-text, #e9edef); align-items:center; justify-content:center; cursor:pointer; box-shadow:var(--wa-float-shadow, 0 4px 14px rgba(0,0,0,0.45)); z-index:20; transition:all 0.15s ease;">
              <span class="material-symbols-outlined" style="font-size:22px; color:var(--wa-accent, #00a884);">keyboard_arrow_down</span>
            </button>
          </div>

          <!-- In-Chat Order Staging & Verification Panel -->
          <div id="ai-chat-staging-panel" style="display:none; border-top:1px solid var(--wa-divider, #222d34); background:var(--wa-card, #182229); flex-shrink:0;"></div>

          <!-- Docked Quoted Reply Preview Bar -->
          <div id="ai-reply-preview-bar" style="display:none; padding:8px 16px; background:var(--wa-card, #182229); border-top:1px solid var(--wa-divider, #222d34); align-items:center; justify-content:space-between; gap:10px; flex-shrink:0;">
            <div style="flex:1; min-width:0; padding:6px 10px; background:var(--wa-surface, #202c33); border-left:4px solid var(--wa-accent, #00a884); border-radius:6px;">
              <div id="ai-reply-preview-sender" style="font-size:11.5px; font-weight:800; color:var(--wa-accent, #00a884); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">Customer</div>
              <div id="ai-reply-preview-text" style="font-size:12px; color:var(--wa-text-2, #8696a0); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;"></div>
            </div>
            <button type="button" id="btn-reply-takeover-now" style="display:none; height:30px; padding:0 10px; border-radius:8px; border:none; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); font-size:11.5px; font-weight:800; cursor:pointer; flex-shrink:0;">Take Over &amp; Reply</button>
            <button type="button" id="btn-clear-reply-preview" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; display:flex; align-items:center; padding:4px; flex-shrink:0;" title="Cancel reply">
              <span class="material-symbols-outlined" style="font-size:18px;">close</span>
            </button>
          </div>

          <!-- Attachment Preview Bar -->
          <div id="ai-chat-attachment-preview" style="display:none; padding:8px 16px; background:var(--wa-card, #182229); border-top:1px solid var(--wa-divider, #222d34); align-items:center; justify-content:space-between; gap:10px; flex-shrink:0;">
            <div style="display:flex; align-items:center; gap:10px; overflow:hidden;">
              <div id="ai-attachment-thumb" style="width:36px; height:36px; border-radius:6px; background:var(--wa-surface-2, #2a3942); display:flex; align-items:center; justify-content:center; overflow:hidden; flex-shrink:0;"></div>
              <div style="display:flex; flex-direction:column; overflow:hidden;">
                <span id="ai-attachment-name" style="font-size:12.5px; font-weight:600; color:var(--wa-text, #e9edef); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:280px;"></span>
                <span id="ai-attachment-size" style="font-size:10.5px; color:var(--wa-text-2, #8696a0);"></span>
              </div>
            </div>
            <button type="button" id="btn-remove-attachment" style="background:none; border:none; color:var(--wa-red-text, #fca5a5); cursor:pointer; display:flex; align-items:center; padding:4px;" title="Remove attachment">
              <span class="material-symbols-outlined" style="font-size:18px;">close</span>
            </button>
          </div>

          <!-- Chat Input Area -->
          <div id="ai-message-input-area" style="position:relative; z-index:30; padding:10px 16px; border-top:1px solid var(--wa-divider, #222d34); background:var(--wa-surface, #202c33); display:none; align-items:center; gap:10px; flex-shrink:0;">
            <!-- Hidden File Inputs (offscreen instead of display:none for Android WebView compatibility) -->
            <input type="file" id="ai-file-image" accept="image/*" style="position:fixed; left:-9999px; top:-9999px; width:1px; height:1px; opacity:0; pointer-events:none;" />
            <input type="file" id="ai-file-doc" accept=".pdf,.doc,.docx,.xls,.xlsx,.csv,.txt,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/plain,text/csv" style="position:fixed; left:-9999px; top:-9999px; width:1px; height:1px; opacity:0; pointer-events:none;" />

            <!-- Attach (+) Button -->
            <div style="position:relative;">
              <button type="button" id="btn-chat-attach" style="width:38px; height:38px; border-radius:50%; background:var(--wa-surface-2, #2a3942); border:1px solid var(--wa-border, #3b4a54); color:var(--wa-accent, #00a884); display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;" title="Attach photo or document">
                <span class="material-symbols-outlined" style="font-size:22px;">add</span>
              </button>

              <!-- Attach Menu Popover -->
              <div id="ai-attach-menu" style="display:none; position:absolute; bottom:48px; left:0; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:12px; padding:6px; box-shadow:var(--wa-menu-shadow, 0 8px 24px rgba(0,0,0,0.5)); z-index:250; min-width:185px; flex-direction:column; gap:2px;">
                <button type="button" id="btn-attach-photo" style="display:flex; align-items:center; gap:10px; width:100%; height:38px; padding:0 12px; background:none; border:none; border-radius:8px; color:var(--wa-text, #e9edef); font-size:13px; font-weight:500; cursor:pointer; text-align:left;">
                  <span class="material-symbols-outlined" style="font-size:20px; color:var(--wa-accent, #00a884);">image</span>
                  Photos & Images
                </button>
                <button type="button" id="btn-attach-doc" style="display:flex; align-items:center; gap:10px; width:100%; height:38px; padding:0 12px; background:none; border:none; border-radius:8px; color:var(--wa-text, #e9edef); font-size:13px; font-weight:500; cursor:pointer; text-align:left;">
                  <span class="material-symbols-outlined" style="font-size:20px; color:var(--wa-info, #53bdeb);">description</span>
                  Document / PDF
                </button>
              </div>
            </div>

            <!-- Text Input Container -->
            <div id="ai-input-container" style="flex:1; display:flex; align-items:center;">
              <input type="text" id="ai-message-input" style="width:100%; height:42px; background:var(--wa-input-bg, #2a3942); border:none; border-radius:24px; padding:0 18px; color:var(--wa-text, #e9edef); font-size:14px; outline:none; box-sizing:border-box; user-select:text !important;" placeholder="Type message to customer..." />
            </div>

            <!-- Active Voice Recording Container -->
            <div id="ai-recording-container" style="display:none; flex:1; height:42px; background:var(--wa-danger-bg, #2a1f24); border:1px solid var(--wa-danger-border, #7f1d1d); border-radius:24px; padding:0 14px; align-items:center; justify-content:space-between; gap:10px;">
              <div style="display:flex; align-items:center; gap:8px;">
                <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-danger, #ef4444);">radio_button_checked</span>
                <span id="ai-recording-timer" style="font-size:13px; font-weight:600; color:var(--wa-red-text, #fca5a5); font-variant-numeric:tabular-nums;">00:00</span>
              </div>
              <button type="button" id="btn-cancel-voice-record" style="height:28px; padding:0 12px; background:var(--wa-chip-bg, rgba(255,255,255,0.08)); border:none; border-radius:14px; color:var(--wa-text, #e9edef); font-size:12px; cursor:pointer;" title="Cancel recording">
                Cancel
              </button>
            </div>

            <!-- Microphone Button (Record Voice Note) -->
            <button type="button" id="btn-mic-voice-record" style="width:40px; height:40px; border-radius:50%; background:var(--wa-surface-2, #2a3942); border:1px solid var(--wa-border, #3b4a54); color:var(--wa-accent, #00a884); display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;" title="Record voice note">
              <span class="material-symbols-outlined" style="font-size:20px;">mic</span>
            </button>

            <!-- Send Button -->
            <button id="btn-send-message" style="width:40px; height:40px; border-radius:50%; background:var(--wa-accent, #00a884); border:none; color:var(--wa-on-accent, #111b21); display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0; transition:transform 0.15s;" title="Send message">
              <span class="material-symbols-outlined" style="font-size:20px; font-weight:700;">send</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;

  // --- WhatsApp Hub: Sidebar Switcher (Chats vs Pending Bills) ---
  const tabChats = document.getElementById('tab-btn-chats');
  const tabBills = document.getElementById('tab-btn-bills');
  const chatsPanel = document.getElementById('ai-chats-panel');
  const billsPanel = document.getElementById('ai-pending-bills-panel');

  const switchWaTab = (tab) => {
    waActiveSidebarTab = tab;
    if (tab === 'chats') {
      if (tabChats) {
        tabChats.style.background = 'var(--wa-accent, #00a884)';
        tabChats.style.color = 'var(--wa-on-accent, #111b21)';
      }
      if (tabBills) {
        tabBills.style.background = 'transparent';
        tabBills.style.color = 'var(--wa-text-2, #8696a0)';
      }
      if (chatsPanel) chatsPanel.style.display = 'flex';
      if (billsPanel) billsPanel.style.display = 'none';
      renderConversationList(cachedConvos);
    } else {
      if (tabBills) {
        tabBills.style.background = 'var(--wa-accent, #00a884)';
        tabBills.style.color = 'var(--wa-on-accent, #111b21)';
      }
      if (tabChats) {
        tabChats.style.background = 'transparent';
        tabChats.style.color = 'var(--wa-text-2, #8696a0)';
      }
      if (chatsPanel) chatsPanel.style.display = 'none';
      if (billsPanel) billsPanel.style.display = 'flex';
      renderPendingBillsList(cachedPendingBills);
    }
  };

  if (tabChats) tabChats.addEventListener('click', () => switchWaTab('chats'));
  if (tabBills) tabBills.addEventListener('click', () => switchWaTab('bills'));
  switchWaTab(waActiveSidebarTab || 'chats');

  // General Chats Search (filters contacts, numbers, order IDs, last message & older transcript messages)
  const chatsSearchInput = document.getElementById('wa-chats-search-input');
  const clearChatsSearchBtn = document.getElementById('btn-clear-chats-search');
  const triggerChatsSearch = (rawVal) => {
    waChatsSearch = (rawVal || '').trim();
    if (clearChatsSearchBtn) {
      clearChatsSearchBtn.style.display = waChatsSearch ? 'flex' : 'none';
    }
    if (waChatsSearchTimer) {
      clearTimeout(waChatsSearchTimer);
      waChatsSearchTimer = null;
    }
    const seq = ++waChatsSearchSeq;
    if (!waChatsSearch) {
      waChatsServerSearchResults = new Map();
      renderConversationList(cachedConvos);
      return;
    }
    renderConversationList(cachedConvos);
    waChatsSearchTimer = setTimeout(async () => {
      const matches = await aiStore.searchMessages(waChatsSearch);
      if (seq !== waChatsSearchSeq) return;
      const map = new Map();
      for (const m of matches) {
        if (m && m.phone && !map.has(m.phone)) {
          map.set(m.phone, m);
        }
      }
      waChatsServerSearchResults = map;
      renderConversationList(cachedConvos);
    }, 180);
  };
  if (chatsSearchInput) {
    chatsSearchInput.addEventListener('input', () => triggerChatsSearch(chatsSearchInput.value));
    chatsSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && chatsSearchInput.value) {
        e.preventDefault();
        chatsSearchInput.value = '';
        triggerChatsSearch('');
      }
    });
  }
  if (clearChatsSearchBtn) {
    clearChatsSearchBtn.addEventListener('click', () => {
      if (chatsSearchInput) {
        chatsSearchInput.value = '';
        chatsSearchInput.focus();
      }
      triggerChatsSearch('');
    });
  }

  // Filter chips in Pending Bills
  el.querySelectorAll('.wa-bill-filter-chip').forEach(chip => {
    chip.addEventListener('click', () => {
      el.querySelectorAll('.wa-bill-filter-chip').forEach(c => {
        c.classList.remove('wa-bill-filter-chip--active');
        c.style.background = 'var(--wa-surface, #202c33)';
        const f = c.dataset.filter;
        c.style.color = f === 'needs_fee' ? 'var(--wa-amber, #F59E0B)' : (f === 'awaiting_payment' ? 'var(--wa-info, #53bdeb)' : (f === 'receipt_uploaded' ? 'var(--wa-accent, #00a884)' : (f === 'confirmed' ? 'var(--wa-purple, #a855f7)' : 'var(--wa-text-2, #8696a0)')));
        const badge = c.querySelector('.wa-filter-count');
        if (badge) {
          if (f === 'needs_fee') {
            badge.style.background = 'rgba(245,158,11,0.22)';
            badge.style.color = 'var(--wa-amber, #F59E0B)';
          } else if (f === 'awaiting_payment') {
            badge.style.background = 'rgba(83,189,235,0.2)';
            badge.style.color = 'var(--wa-info, #53bdeb)';
          } else if (f === 'receipt_uploaded') {
            badge.style.background = 'rgba(0,168,132,0.22)';
            badge.style.color = 'var(--wa-accent, #00a884)';
          } else if (f === 'confirmed') {
            badge.style.background = 'rgba(168,85,247,0.22)';
            badge.style.color = 'var(--wa-purple, #c084fc)';
          } else {
            badge.style.background = 'var(--wa-surface-2, #2a3942)';
            badge.style.color = 'var(--wa-text, #e9edef)';
          }
        }
      });
      chip.classList.add('wa-bill-filter-chip--active');
      chip.style.background = 'var(--wa-accent, #00a884)';
      chip.style.color = 'var(--wa-on-accent, #111b21)';
      const activeBadge = chip.querySelector('.wa-filter-count');
      if (activeBadge) {
        activeBadge.style.background = 'var(--wa-badge-bg, rgba(17,27,33,0.75))';
        activeBadge.style.color = 'var(--wa-badge-text, #e9edef)';
      }
      waBillFilter = chip.dataset.filter;
      renderPendingBillsList(cachedPendingBills);
    });
  });

  const billsSearchInput = document.getElementById('wa-bills-search-input');
  const clearBillsSearchBtn = document.getElementById('btn-clear-bills-search');
  if (billsSearchInput) {
    billsSearchInput.addEventListener('input', () => {
      waBillsSearch = (billsSearchInput.value || '').trim();
      if (clearBillsSearchBtn) {
        clearBillsSearchBtn.style.display = waBillsSearch ? 'flex' : 'none';
      }
      renderPendingBillsList(cachedPendingBills);
    });
  }
  if (clearBillsSearchBtn) {
    clearBillsSearchBtn.addEventListener('click', () => {
      waBillsSearch = '';
      if (billsSearchInput) {
        billsSearchInput.value = '';
        billsSearchInput.focus();
      }
      clearBillsSearchBtn.style.display = 'none';
      renderPendingBillsList(cachedPendingBills);
    });
  }

  // In-Chat Search (WhatsApp-style magnifying glass + Prev/Next hit stepper)
  const btnChatSearch = document.getElementById('btn-chat-search');
  const chatSearchInput = document.getElementById('ai-chat-search-input');
  const btnChatSearchPrev = document.getElementById('btn-chat-search-prev');
  const btnChatSearchNext = document.getElementById('btn-chat-search-next');
  const btnChatSearchClose = document.getElementById('btn-chat-search-close');
  const msgListViewport = document.getElementById('ai-message-list');
  const btnScrollBottom = document.getElementById('btn-chat-scroll-bottom');

  const openInChatSearch = (prefillQuery = '') => {
    if (!currentPhone) return;
    waInChatSearchOpen = true;
    if (prefillQuery && !waInChatSearchQuery) {
      waInChatSearchQuery = prefillQuery;
    }
    waInChatTotalHits = countInChatMatches(cachedMsgs, waInChatSearchQuery);
    waInChatMatchIndex = waInChatTotalHits > 0 ? waInChatTotalHits - 1 : 0;
    updateInChatSearchControls();
    if (chatSearchInput) {
      chatSearchInput.focus();
      chatSearchInput.select();
    }
    if (waInChatSearchQuery.trim()) {
      renderCachedTranscript({ scrollToActiveHit: true });
    }
  };

  const closeInChatSearch = () => {
    resetInChatSearchState({ keepBarClosed: true });
    renderCachedTranscript({ preserveScroll: true });
  };

  const stepInChatMatch = (delta) => {
    if (!waInChatTotalHits) return;
    waInChatMatchIndex = (waInChatMatchIndex + delta + waInChatTotalHits) % waInChatTotalHits;
    updateInChatSearchControls();
    renderCachedTranscript({ scrollToActiveHit: true });
  };

  if (btnChatSearch) {
    btnChatSearch.addEventListener('click', () => {
      if (waInChatSearchOpen) {
        closeInChatSearch();
      } else {
        openInChatSearch();
      }
    });
  }
  if (chatSearchInput) {
    chatSearchInput.addEventListener('input', () => {
      waInChatSearchQuery = chatSearchInput.value || '';
      waInChatTotalHits = countInChatMatches(cachedMsgs, waInChatSearchQuery);
      // Start at the newest matching message (bottom-most hit), like WhatsApp
      waInChatMatchIndex = waInChatTotalHits > 0 ? waInChatTotalHits - 1 : 0;
      updateInChatSearchControls();
      renderCachedTranscript({ scrollToActiveHit: !!waInChatSearchQuery.trim(), preserveScroll: !waInChatSearchQuery.trim() });
    });
    chatSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        stepInChatMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeInChatSearch();
      }
    });
  }
  if (btnChatSearchPrev) {
    btnChatSearchPrev.addEventListener('click', () => stepInChatMatch(-1));
  }
  if (btnChatSearchNext) {
    btnChatSearchNext.addEventListener('click', () => stepInChatMatch(1));
  }
  if (btnChatSearchClose) {
    btnChatSearchClose.addEventListener('click', () => closeInChatSearch());
  }

  chatSearchKeyListener = (e) => {
    if (!container || !container.isConnected || !container.classList.contains('screen--active')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && currentPhone) {
      e.preventDefault();
      openInChatSearch();
    } else if (e.key === 'Escape') {
      const actionsModal = document.getElementById('ai-chat-actions-modal');
      if (actionsModal && actionsModal.style.display !== 'none') {
        e.preventDefault();
        actionsModal.style.display = 'none';
      } else if (waInChatSearchOpen) {
        e.preventDefault();
        closeInChatSearch();
      }
    }
  };
  document.addEventListener('keydown', chatSearchKeyListener);

  if (msgListViewport) {
    msgListViewport.addEventListener('scroll', () => {
      updateScrollBottomButton(msgListViewport);
    }, { passive: true });
  }
  if (btnScrollBottom) {
    btnScrollBottom.addEventListener('click', () => {
      const listEl = document.getElementById('ai-message-list');
      if (listEl) scrollChatToBottom(listEl, { trackLateLoads: true });
    });
  }

  // Pre-Bill Bank Pill -> jump to Settings for permitted admins, or show account info modal
  updateWaBankPill();
  waBankUnsub = settingsStore.subscribe(() => updateWaBankPill());
  const bankPill = document.getElementById('wa-bank-pill');
  if (bankPill) {
    bankPill.addEventListener('click', () => {
      if (canCurrentUserManageSettings()) {
        window.location.hash = '#/settings?tab=general&ws=WHATSAPP';
      } else {
        openWaBankInfoModal();
      }
    });
  }

  // Digital Z-Report button click
  const btnZReport = document.getElementById('btn-wa-zreport');
  if (btnZReport) {
    btnZReport.addEventListener('click', () => {
      openWhatsAppZReportModal();
    });
  }

  // SuperAdmin AI Daily Menu toggle button click
  const btnAiMenuAvail = document.getElementById('btn-wa-ai-menu-avail');
  if (btnAiMenuAvail) {
    btnAiMenuAvail.addEventListener('click', () => {
      openAIMenuAvailabilityModal('RESTAURANT');
    });
  }

  // Mobile Back Button (active chat -> conversations/bills list)
  const btnMobileBack = document.getElementById('btn-ai-mobile-back');
  if (btnMobileBack) {
    btnMobileBack.addEventListener('click', () => {
      setMobileChatOpen(false);
    });
  }

  // Mobile Topbar Overflow Menu
  const btnMobileMenu = document.getElementById('btn-ai-mobile-menu');
  const mobileHubMenu = document.getElementById('ai-mobile-hub-menu');
  if (btnMobileMenu && mobileHubMenu) {
    btnMobileMenu.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = mobileHubMenu.style.display === 'flex';
      mobileHubMenu.style.display = isOpen ? 'none' : 'flex';
    });
    const mobBankBtn = document.getElementById('mob-menu-bank');
    if (mobBankBtn) {
      mobBankBtn.addEventListener('click', () => {
        mobileHubMenu.style.display = 'none';
        if (bankPill) bankPill.click();
      });
    }
    const mobZReportBtn = document.getElementById('mob-menu-zreport');
    if (mobZReportBtn) {
      mobZReportBtn.addEventListener('click', () => {
        mobileHubMenu.style.display = 'none';
        if (btnZReport) btnZReport.click();
      });
    }
    const mobAiMenuBtn = document.getElementById('mob-menu-ai-menu-avail');
    if (mobAiMenuBtn) {
      mobAiMenuBtn.addEventListener('click', () => {
        mobileHubMenu.style.display = 'none';
        openAIMenuAvailabilityModal('RESTAURANT');
      });
    }
    const mobReconnectBtn = document.getElementById('mob-menu-reconnect');
    if (mobReconnectBtn) {
      mobReconnectBtn.addEventListener('click', () => {
        mobileHubMenu.style.display = 'none';
        document.getElementById('btn-reconnect-wa')?.click();
      });
    }
    const mobDisconnectBtn = document.getElementById('mob-menu-disconnect');
    if (mobDisconnectBtn) {
      mobDisconnectBtn.addEventListener('click', () => {
        mobileHubMenu.style.display = 'none';
        document.getElementById('btn-disconnect-wa')?.click();
      });
    }
  }

  // Incoming Sound & Vibrate Alert Toggles
  const syncAlertToggleButtons = () => {
    const soundOn = localStorage.getItem('rms_wa_sound_enabled') !== 'false';
    const vibrateOn = localStorage.getItem('rms_wa_vibrate_enabled') !== 'false';
    const sIcon = document.getElementById('wa-sound-icon');
    const sLbl = document.getElementById('wa-sound-label');
    if (sIcon && sLbl) {
      sIcon.textContent = soundOn ? 'volume_up' : 'volume_off';
      sIcon.style.color = soundOn ? 'var(--wa-accent, #00a884)' : 'var(--wa-text-2, #8696a0)';
      sLbl.textContent = `Message Sound: ${soundOn ? 'On' : 'Off'}`;
    }
    const vIcon = document.getElementById('wa-vibrate-icon');
    const vLbl = document.getElementById('wa-vibrate-label');
    if (vIcon && vLbl) {
      vIcon.textContent = vibrateOn ? 'vibration' : 'mobile_off';
      vIcon.style.color = vibrateOn ? 'var(--wa-accent, #00a884)' : 'var(--wa-text-2, #8696a0)';
      vLbl.textContent = `Vibrate Alerts: ${vibrateOn ? 'On' : 'Off'}`;
    }
  };
  syncAlertToggleButtons();

  const toggleSoundSetting = () => {
    const next = localStorage.getItem('rms_wa_sound_enabled') === 'false';
    localStorage.setItem('rms_wa_sound_enabled', next ? 'true' : 'false');
    syncAlertToggleButtons();
    if (next && typeof window.rmsPlayWhatsAppAlert === 'function') {
      const prevVib = localStorage.getItem('rms_wa_vibrate_enabled');
      localStorage.setItem('rms_wa_vibrate_enabled', 'false');
      window.rmsPlayWhatsAppAlert(false);
      if (prevVib === null) localStorage.removeItem('rms_wa_vibrate_enabled');
      else localStorage.setItem('rms_wa_vibrate_enabled', prevVib);
    }
    showToast(`WhatsApp message sound ${next ? 'enabled' : 'muted'}`, 'info');
  };
  const toggleVibrateSetting = () => {
    const next = localStorage.getItem('rms_wa_vibrate_enabled') === 'false';
    localStorage.setItem('rms_wa_vibrate_enabled', next ? 'true' : 'false');
    syncAlertToggleButtons();
    if (next && typeof navigator.vibrate === 'function') {
      try { navigator.vibrate(50); } catch (_) { }
    }
    showToast(`WhatsApp message vibration ${next ? 'enabled' : 'disabled'}`, 'info');
  };
  document.getElementById('btn-wa-sound-toggle')?.addEventListener('click', toggleSoundSetting);
  document.getElementById('btn-wa-vibrate-toggle')?.addEventListener('click', toggleVibrateSetting);

  // Voice & Video Call Handoff + Right-Side Chat Actions Modal
  const chatActionsModal = document.getElementById('ai-chat-actions-modal');
  const closeChatActionsModal = () => {
    if (chatActionsModal) chatActionsModal.style.display = 'none';
  };
  document.getElementById('btn-chat-more-menu')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentPhone || !chatActionsModal) return;
    chatActionsModal.style.display = chatActionsModal.style.display === 'flex' ? 'none' : 'flex';
  });
  document.getElementById('btn-close-chat-actions-modal')?.addEventListener('click', closeChatActionsModal);
  chatActionsModal?.addEventListener('click', (e) => {
    if (e.target === chatActionsModal) closeChatActionsModal();
  });
  document.getElementById('chat-act-voice-call')?.addEventListener('click', () => {
    closeChatActionsModal();
    if (currentPhone) routeToWhatsAppCall(false);
  });
  document.getElementById('chat-act-video-call')?.addEventListener('click', () => {
    closeChatActionsModal();
    if (currentPhone) routeToWhatsAppCall(true);
  });
  document.getElementById('chat-act-search')?.addEventListener('click', () => {
    closeChatActionsModal();
    openInChatSearch();
  });
  document.getElementById('btn-chat-call-voice')?.addEventListener('click', () => {
    if (currentPhone) routeToWhatsAppCall(false);
  });
  document.getElementById('btn-chat-call-video')?.addEventListener('click', () => {
    if (currentPhone) routeToWhatsAppCall(true);
  });

  // Quoted Reply Preview Bar Controls
  document.getElementById('btn-clear-reply-preview')?.addEventListener('click', () => {
    clearReplyPreview();
  });
  document.getElementById('btn-reply-takeover-now')?.addEventListener('click', async () => {
    if (!currentPhone) return;
    await aiStore.setHandlingState(currentPhone, 'STAFF_HANDLING');
    await loadConversation(currentPhone);
    loadConversations();
    const input = document.getElementById('ai-message-input');
    input?.focus();
  });

  // Multi-Select Action Bar Controls
  document.getElementById('btn-multiselect-cancel')?.addEventListener('click', () => {
    exitMultiSelectMode();
  });
  document.getElementById('btn-multiselect-star')?.addEventListener('click', async () => {
    if (!currentPhone || waSelectedMsgIds.size === 0) return;
    for (const mid of Array.from(waSelectedMsgIds)) {
      await aiStore.starMessage(currentPhone, mid, true).catch(() => { });
    }
    showToast(`Starred ${waSelectedMsgIds.size} message(s)`, 'success');
    exitMultiSelectMode();
    loadConversation(currentPhone, true);
  });
  document.getElementById('btn-multiselect-forward')?.addEventListener('click', () => {
    if (!currentPhone || waSelectedMsgIds.size === 0) return;
    const ids = Array.from(waSelectedMsgIds);
    openForwardMessagesModal(currentPhone, ids);
  });
  document.getElementById('btn-multiselect-delete')?.addEventListener('click', async (e) => {
    if (!currentPhone || waSelectedMsgIds.size === 0) return;
    const ids = Array.from(waSelectedMsgIds);
    const ok = await showConfirm(`Delete ${ids.length} selected message(s) from the POS transcript?`, e.currentTarget, { danger: true, okLabel: 'Delete for me' });
    if (!ok) return;
    for (const mid of ids) {
      await aiStore.deleteMessage(currentPhone, mid, 'me').catch(() => { });
    }
    showToast(`Deleted ${ids.length} message(s)`, 'info');
    exitMultiSelectMode();
    loadConversations(true);
    loadConversation(currentPhone, true);
  });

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
    closeChatActionsModal();
    const phone = currentPhone;
    const anchorEl = document.getElementById('btn-chat-more-menu') || e.currentTarget;
    const ok = await showConfirm(
      'Delete this entire conversation from the POS transcript?<br><span style="opacity:0.75;font-size:12px;">Messages stay on the customer\'s phone.</span>',
      anchorEl,
      { danger: true, okLabel: 'Clear Chat' }
    );
    if (!ok) return;
    try {
      await aiStore.clearConversation(phone);
      currentPhone = null;
      renderedChatPhone = null;
      cachedMsgs = [];
      resetTranscriptState();
      resetInChatSearchState({ keepBarClosed: true });
      resetActiveStagingUI();
      setMobileChatOpen(false);
      showToast('Conversation cleared', 'success');
      loadConversations();
    } catch (err) {
      showToast(err?.message || 'Could not clear the conversation', 'error');
    }
  });

  // Attach (+) popover menu
  const btnAttach = document.getElementById('btn-chat-attach');
  const attachMenu = document.getElementById('ai-attach-menu');
  if (btnAttach && attachMenu) {
    btnAttach.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = attachMenu.style.display === 'flex';
      attachMenu.style.display = open ? 'none' : 'flex';
    });
    attachDocClickListener = (e) => {
      if (attachMenu && !attachMenu.contains(e.target) && (!btnAttach || !btnAttach.contains(e.target))) {
        attachMenu.style.display = 'none';
      }
      if (mobileHubMenu && !mobileHubMenu.contains(e.target) && (!btnMobileMenu || !btnMobileMenu.contains(e.target))) {
        mobileHubMenu.style.display = 'none';
      }
    };
    document.addEventListener('click', attachDocClickListener);
  }

  const btnAttachPhoto = document.getElementById('btn-attach-photo');
  const fileImage = document.getElementById('ai-file-image');
  if (btnAttachPhoto && fileImage) {
    btnAttachPhoto.addEventListener('click', (e) => {
      e.stopPropagation();
      if (attachMenu) attachMenu.style.display = 'none';
      try { fileImage.value = ''; } catch (_) { }
      fileImage.click();
    });
    fileImage.addEventListener('change', () => {
      if (fileImage.files && fileImage.files[0]) {
        handleFileSelection(fileImage.files[0]);
      }
    });
  }

  const btnAttachDoc = document.getElementById('btn-attach-doc');
  const fileDoc = document.getElementById('ai-file-doc');
  if (btnAttachDoc && fileDoc) {
    btnAttachDoc.addEventListener('click', (e) => {
      e.stopPropagation();
      if (attachMenu) attachMenu.style.display = 'none';
      try { fileDoc.value = ''; } catch (_) { }
      fileDoc.click();
    });
    fileDoc.addEventListener('change', () => {
      if (fileDoc.files && fileDoc.files[0]) {
        handleFileSelection(fileDoc.files[0]);
      }
    });
  }

  const btnRemoveAttach = document.getElementById('btn-remove-attachment');
  if (btnRemoveAttach) {
    btnRemoveAttach.addEventListener('click', () => {
      clearAttachmentPreview();
    });
  }

  // Voice note microphone
  const btnMic = document.getElementById('btn-mic-voice-record');
  if (btnMic) {
    btnMic.addEventListener('click', async () => {
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        document.getElementById('btn-send-message').click();
      } else {
        if (localStorage.getItem('rms_mic_allowed') !== 'true') {
          const ok = await showConfirm(
            '<strong>Allow Microphone Access?</strong><br><span style="font-size:12px;opacity:0.8;">RMS uses your microphone to record and send WhatsApp voice notes.</span>',
            btnMic,
            { okLabel: 'Allow & Record', cancelLabel: 'Cancel' }
          );
          if (!ok) return;
          localStorage.setItem('rms_mic_allowed', 'true');
        }
        await startVoiceRecording();
      }
    });
  }

  const btnCancelRec = document.getElementById('btn-cancel-voice-record');
  if (btnCancelRec) {
    btnCancelRec.addEventListener('click', async () => {
      await stopVoiceRecording(true);
      showToast('Recording cancelled', 'info');
    });
  }

  document.getElementById('btn-send-message').addEventListener('click', async () => {
    if (!currentPhone) return;

    // Check if voice note recording is active
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      const audioData = await stopVoiceRecording(false);
      if (!audioData) return;
      const btn = document.getElementById('btn-send-message');
      btn.disabled = true;
      try {
        const quoteOpts = waPendingReply ? {
          quoted_id: waPendingReply.id,
          quoted_text: waPendingReply.text,
          quoted_sender: waPendingReply.sender,
        } : {};
        const res = await aiStore.sendMessage(currentPhone, '', {
          mimetype: audioData.mimetype,
          base64: audioData.base64,
          filename: audioData.filename,
          duration: audioData.duration || 2
        }, quoteOpts);
        clearReplyPreview();
        if (res && res.media_url && audioData.duration > 0) {
          saveKnownVoiceDuration(res.media_url, audioData.duration);
        }
        setTimeout(() => loadConversation(currentPhone, false, { forceScrollBottom: true }), 500);
      } catch (err) {
        showToast(err?.message || 'Could not send voice note. Please try again.', 'error');
      } finally {
        btn.disabled = false;
      }
      return;
    }

    const input = document.getElementById('ai-message-input');
    const text = input.value.trim();
    const media = pendingAttachment;

    if (!text && !media) return;

    const btn = document.getElementById('btn-send-message');
    btn.disabled = true;
    try {
      const quoteOpts = waPendingReply ? {
        quoted_id: waPendingReply.id,
        quoted_text: waPendingReply.text,
        quoted_sender: waPendingReply.sender,
      } : {};
      await aiStore.sendMessage(currentPhone, text, media ? {
        mimetype: media.mimetype,
        base64: media.base64,
        filename: media.filename
      } : null, quoteOpts);
      input.value = '';
      clearAttachmentPreview();
      clearReplyPreview();
      setTimeout(() => loadConversation(currentPhone, false, { forceScrollBottom: true }), 500);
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

    // Support pasting screenshots or images directly from clipboard
    msgInput.addEventListener('paste', (e) => {
      const items = (e.clipboardData || window.clipboardData)?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.indexOf('image') !== -1) {
          const file = items[i].getAsFile();
          if (file) {
            handleFileSelection(file);
            e.preventDefault();
            break;
          }
        }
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
  let disconnectBusy = false;
  disconnectBtn?.addEventListener('click', async () => {
    if (disconnectBusy || disconnectBtn.disabled) return;
    if (mobileHubMenu) mobileHubMenu.style.display = 'none';
    disconnectBusy = true;
    try {
      const status = await aiStore.getSessionStatus();
      const phone = status && status.phoneNumber ? status.phoneNumber : '';
      const confirmed = await openWaDisconnectConfirmModal(phone);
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
    } finally {
      disconnectBusy = false;
    }
  });

  // Keep the header honest about the live WhatsApp state and auto-heal on reconnect/wake.
  let waPollFailures = 0;
  let wasWaConnected = false;
  let lastAutoStartAttemptAt = 0;
  async function refreshWaConnectionState() {
    if (!isAiScreenActive()) return;
    const pill = document.getElementById('wa-connection-pill');
    const btn = document.getElementById('btn-disconnect-wa');
    const reconnect = document.getElementById('btn-reconnect-wa');
    if (!pill || !btn || !reconnect) return;
    const mobReconnectLabel = document.getElementById('mob-menu-reconnect-label');

    const status = await aiStore.getSessionStatus();

    if (!status || status.status === 'bridge_unreachable') {
      waPollFailures++;
      wasWaConnected = false;
      pill.style.display = 'inline-block';
      pill.textContent = 'WhatsApp: restarting…';
      pill.dataset.waState = 'warning';
      pill.style.color = '';
      btn.style.display = 'none';
      return;
    }
    waPollFailures = 0;

    const state = status.status;
    const connected = state === 'open';
    const byUser = state === 'disconnected_by_user' || status.manuallyDisabled;
    const needsRelink = state === 'needs_relink' || status.needsRelink;

    if (connected && !wasWaConnected) {
      loadConversations().catch(() => { });
      if (currentPhone && !conversationsForbidden) {
        loadConversation(currentPhone, true);
      }
    }
    wasWaConnected = connected;

    if (!connected && !byUser && !needsRelink && (state === 'not_started' || state === 'closed' || state === 'close')) {
      const nowMs = Date.now();
      if (nowMs - lastAutoStartAttemptAt > 15000) {
        lastAutoStartAttemptAt = nowMs;
        api.post('/ai/sessions/default_restaurant_line/start').catch(() => { });
      }
    }

    pill.style.display = 'inline-block';
    pill.style.color = '';
    if (connected) {
      pill.textContent = `WhatsApp: ${status.phoneNumber || 'connected'}`;
      pill.dataset.waState = 'connected';
      btn.style.display = 'flex';
      if (mobReconnectLabel) mobReconnectLabel.textContent = 'Reconnect WhatsApp';
    } else if (needsRelink) {
      pill.textContent = 'WhatsApp: needs re-linking';
      pill.dataset.waState = 'error';
      btn.style.display = 'none';
      if (mobReconnectLabel) mobReconnectLabel.textContent = 'Reconnect WhatsApp';
    } else if (byUser) {
      pill.textContent = 'WhatsApp: disconnected';
      pill.dataset.waState = 'error';
      btn.style.display = 'none';
      if (mobReconnectLabel) mobReconnectLabel.textContent = 'Connect WhatsApp';
    } else {
      pill.textContent = `WhatsApp: ${state}`;
      pill.dataset.waState = 'warning';
      btn.style.display = 'none';
      if (mobReconnectLabel) mobReconnectLabel.textContent = 'Connect WhatsApp';
    }
  }
  // Check WhatsApp link state in background so it never blocks conversation rendering
  refreshWaConnectionState().catch(() => { });
  if (waStateInterval) clearInterval(waStateInterval);
  waStateInterval = setInterval(refreshWaConnectionState, 5000);

  const onAppWakeOrFocus = () => {
    if (!isAiScreenActive()) return;
    refreshWaConnectionState().catch(() => { });
    loadConversations().catch(() => { });
    if (currentPhone && !conversationsForbidden) {
      loadConversation(currentPhone, true);
    }
  };
  waWakeFocusListener = onAppWakeOrFocus;
  waWakeOnlineListener = onAppWakeOrFocus;
  waWakeVisibilityListener = () => {
    if (document.visibilityState === 'visible') onAppWakeOrFocus();
  };
  window.addEventListener('focus', waWakeFocusListener);
  window.addEventListener('online', waWakeOnlineListener);
  document.addEventListener('visibilitychange', waWakeVisibilityListener);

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
          <span class="material-symbols-outlined" style="font-size:72px;color:var(--wa-success-strong, #10B981);">check_circle</span>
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
        try { await api.post('/ai/sessions/default_restaurant_line/start'); } catch (_) { }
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
  if (cachedConvos.length === 0) {
    try {
      const saved = sessionStorage.getItem('rms_ai_convos_cache');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) cachedConvos = parsed;
      }
    } catch (_) { }
  }
  if (cachedConvos.length > 0) {
    renderConversationList(cachedConvos);
  }
  loadConversations().catch(() => { });

  if (refreshInterval) clearInterval(refreshInterval);
  refreshInterval = setInterval(() => {
    if (!isAiScreenActive()) return;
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

  const normPhone = p => String(p || '').replace(/[^\d]/g, '');
  const matchesCurrentChat = (detail) => {
    if (!currentPhone) return false;
    const evP = normPhone(detail?.phone);
    const evR = normPhone(detail?.real_phone);
    if (!evP && !evR) return true;
    const curP = normPhone(currentPhone);
    const curConvo = cachedConvos.find(c => c.phone === currentPhone);
    const curR = normPhone(curConvo?.real_phone);
    return (evP && (evP === curP || (curR && evP === curR))) || (evR && (evR === curP || (curR && evR === curR)));
  };

  // Real-time update whenever a WhatsApp message arrives via WebSocket
  waMsgListener = (ev) => {
    if (!isAiScreenActive()) return;
    const detail = ev?.detail || {};
    const action = detail.action || 'new';
    const evPhoneRaw = String(detail.phone || '').replace(/^\+/, '');
    const activeMatched = matchesCurrentChat(detail);

    // Optimistic WhatsApp-instant sidebar bump for incoming/outgoing messages
    if (action === 'new' && evPhoneRaw && Array.isArray(cachedConvos)) {
      const tsNumRaw = Number(detail.timestamp) || Math.floor(Date.now() / 1000);
      const tsNum = tsNumRaw > 1e12 ? Math.floor(tsNumRaw / 1000) : tsNumRaw;
      const idx = cachedConvos.findIndex(c => {
        const cp = normPhone(c.phone);
        const cr = normPhone(c.real_phone);
        const ep = normPhone(evPhoneRaw);
        return cp === ep || (cr && cr === ep);
      });
      if (idx >= 0) {
        const item = { ...cachedConvos[idx] };
        if (detail.text) item.last_message_text = detail.text;
        item.last_message_at = tsNum;
        item.last_message_is_from_me = !!detail.is_from_me;
        if (!detail.is_from_me && !detail.sync_only && !activeMatched) {
          item.unread_count = typeof detail.unread_count === 'number'
            ? detail.unread_count
            : (Number(item.unread_count || 0) + 1);
        }
        recentWsConvos.set(normPhone(item.phone), { convo: item, expiresAt: Date.now() + 12000 });
        cachedConvos = [item, ...cachedConvos.filter((_, i) => i !== idx)];
        if (waActiveSidebarTab === 'chats') renderConversationList(cachedConvos);
      } else {
        const newConvo = {
          phone: evPhoneRaw,
          real_phone: detail.real_phone || '',
          customer_name: detail.name || evPhoneRaw,
          handling_state: 'AI_HANDLING',
          last_message_text: detail.text || '',
          last_message_at: tsNum,
          last_message_is_from_me: !!detail.is_from_me,
          unread_count: (!detail.is_from_me && !detail.sync_only && !activeMatched)
            ? (typeof detail.unread_count === 'number' ? detail.unread_count : 1)
            : 0,
        };
        recentWsConvos.set(normPhone(evPhoneRaw), { convo: newConvo, expiresAt: Date.now() + 12000 });
        cachedConvos = [newConvo, ...cachedConvos];
        if (waActiveSidebarTab === 'chats') renderConversationList(cachedConvos);
      }

      // Optimistic zero-delay bubble append in the currently open chat transcript
      if (activeMatched && (detail.text || detail.media_url)) {
        const newMsgId = String(detail.message_id || `ws_${tsNum}_${Math.random().toString(36).slice(2, 7)}`);
        const alreadyExists = cachedMsgs.some(m => String(m.id || '') === newMsgId);
        if (!alreadyExists) {
          const optimisticMsg = {
            id: newMsgId,
            phone: currentPhone,
            is_from_me: !!detail.is_from_me,
            text: detail.text || '',
            media_url: detail.media_url || '',
            quoted_id: detail.quoted_id || '',
            quoted_text: detail.quoted_text || '',
            quoted_sender: detail.quoted_sender || '',
            source_role: detail.source_role || (detail.is_from_me ? 'ai' : 'customer'),
            timestamp: tsNum,
          };
          const pKey = normPhone(currentPhone);
          const list = recentWsMsgsByPhone.get(pKey) || [];
          list.push({ msg: optimisticMsg, expiresAt: Date.now() + 12000 });
          recentWsMsgsByPhone.set(pKey, list.slice(-20));
          cachedMsgs = [...cachedMsgs, optimisticMsg];
          if (!detail.is_from_me) highlightedMsgIds.add(newMsgId);
          renderedMsgIds.add(newMsgId);
          lastRenderedMsgsSig = '';
          renderCachedTranscript({ scrollToActiveHit: false, preserveScroll: false });
        }
      }
    } else if (action === 'read' && evPhoneRaw && Array.isArray(cachedConvos)) {
      const target = cachedConvos.find(c => normPhone(c.phone) === normPhone(evPhoneRaw));
      if (target) {
        target.unread_count = 0;
        if (waActiveSidebarTab === 'chats') renderConversationList(cachedConvos);
      }
    }

    loadConversations();
    if (activeMatched) {
      loadConversation(currentPhone, true);
    }
  };
  window.addEventListener('rms:whatsapp_message', waMsgListener);

  // Real-time update when an order status changes or is cancelled anywhere in the system
  wsOrderChangedListener = () => {
    if (!isAiScreenActive()) return;
    loadConversations();
    if (currentPhone) loadConversation(currentPhone, true);
  };
  ws.on('ORDER_STATUS_CHANGED', wsOrderChangedListener);

  // Initialize Draggable Resizer between Conversations sidebar and Chat panel
  initAiResizer(el);
}

/* ── Draggable Splitter Logic for Conversations & Chat ─────────────────── */
const DEFAULT_AI_SIDEBAR_WIDTH = 340;
const MIN_AI_SIDEBAR_WIDTH = 260;
const MAX_AI_SIDEBAR_WIDTH = 800;
const STORAGE_AI_SIDEBAR_WIDTH_KEY = 'rms_ai_sidebar_width';

let activeAiResizerCleanup = null;

function getSavedAiSidebarWidth() {
  try {
    const saved = localStorage.getItem(STORAGE_AI_SIDEBAR_WIDTH_KEY);
    if (saved) {
      const parsed = parseInt(saved, 10);
      if (!isNaN(parsed) && parsed >= MIN_AI_SIDEBAR_WIDTH && parsed <= MAX_AI_SIDEBAR_WIDTH) {
        return parsed;
      }
    }
  } catch (_) { }
  return DEFAULT_AI_SIDEBAR_WIDTH;
}

function initAiResizer(el) {
  if (activeAiResizerCleanup) {
    try { activeAiResizerCleanup(); } catch (_) { }
    activeAiResizerCleanup = null;
  }

  const resizer = el.querySelector('#ai-pane-resizer');
  const sidebar = el.querySelector('#ai-conversations-sidebar');
  const splitContainer = el.querySelector('#ai-assistant-split-container');
  if (!resizer || !sidebar || !splitContainer) return;

  const currentSavedWidth = getSavedAiSidebarWidth();
  sidebar.style.width = `${currentSavedWidth}px`;
  sidebar.style.flex = `0 0 ${currentSavedWidth}px`;

  let isDragging = false;
  let startX = 0;
  let startWidth = 0;
  let lastDragWidth = currentSavedWidth;
  let hasMoved = false;
  let activePointerId = null;

  const getEffectiveZoom = () => {
    const clientW = splitContainer.clientWidth;
    const rectW = splitContainer.getBoundingClientRect().width;
    if (clientW > 0 && rectW > 0) return rectW / clientW;
    return getAiZoomFactor();
  };

  const getContainerLayoutWidth = () => {
    if (splitContainer.clientWidth > 0) return splitContainer.clientWidth;
    const z = getEffectiveZoom();
    return (splitContainer.getBoundingClientRect().width / z) || window.innerWidth;
  };

  const getSidebarBounds = () => {
    const containerWidth = getContainerLayoutWidth();
    const minW = Math.min(MIN_AI_SIDEBAR_WIDTH, Math.max(180, Math.floor(containerWidth * 0.36)));
    const maxW = Math.min(MAX_AI_SIDEBAR_WIDTH, Math.max(minW, Math.floor(containerWidth - 300)));
    return { minW, maxW };
  };

  const applySidebarWidth = (widthToApply, save = true) => {
    const { minW, maxW } = getSidebarBounds();
    const finalWidth = Math.min(Math.max(Math.round(widthToApply), minW), maxW);

    sidebar.style.width = `${finalWidth}px`;
    sidebar.style.flex = `0 0 ${finalWidth}px`;

    if (save) {
      try {
        localStorage.setItem(STORAGE_AI_SIDEBAR_WIDTH_KEY, String(finalWidth));
      } catch (_) { }
    }
    return finalWidth;
  };

  const persistWidth = (widthToSave) => applySidebarWidth(widthToSave, true);

  const clampCurrentWidth = () => {
    if (isDragging || window.innerWidth <= 768) return;
    const saved = getSavedAiSidebarWidth();
    const { minW, maxW } = getSidebarBounds();
    const clamped = Math.min(Math.max(saved, minW), maxW);
    sidebar.style.width = `${clamped}px`;
    sidebar.style.flex = `0 0 ${clamped}px`;
  };

  clampCurrentWidth();

  const onDragMove = (clientX) => {
    if (!isDragging) return;
    const deltaX = (clientX - startX) / getEffectiveZoom();
    const { minW, maxW } = getSidebarBounds();
    const newWidth = Math.min(Math.max(startWidth + deltaX, minW), maxW);
    lastDragWidth = persistWidth(newWidth);
    hasMoved = true;
  };

  const onGlobalPointerMove = (e) => {
    if (!isDragging) return;
    if (e.cancelable) e.preventDefault();
    onDragMove(e.clientX);
  };

  const onGlobalTouchMove = (e) => {
    if (!isDragging) return;
    if (e.touches && e.touches[0]) {
      if (e.cancelable) e.preventDefault();
      onDragMove(e.touches[0].clientX);
    }
  };

  const cleanupListeners = () => {
    window.removeEventListener('pointermove', onGlobalPointerMove);
    window.removeEventListener('pointerup', onDragEnd);
    window.removeEventListener('pointercancel', onPointerCancel);
    window.removeEventListener('touchmove', onGlobalTouchMove);
    window.removeEventListener('touchend', onDragEnd);
    window.removeEventListener('touchcancel', onDragEnd);
    window.removeEventListener('mousemove', onGlobalPointerMove);
    window.removeEventListener('mouseup', onDragEnd);
  };

  let activeTouchDrag = false;

  const commitDrag = () => {
    resizer.classList.remove('ai-pane-resizer--dragging');
    document.body.classList.remove('ai-resizing');
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;

    if (activePointerId !== null && resizer.releasePointerCapture) {
      try { resizer.releasePointerCapture(activePointerId); } catch (_) { }
    }
    activePointerId = null;
    activeTouchDrag = false;
    cleanupListeners();

    const saveWidth = hasMoved ? lastDragWidth
      : (sidebar.offsetWidth || (sidebar.getBoundingClientRect().width / getEffectiveZoom()) || currentSavedWidth);
    persistWidth(saveWidth);
    hasMoved = false;
  };

  const onDragEnd = () => {
    if (!isDragging) return;
    isDragging = false;
    commitDrag();
  };

  const onPointerCancel = (e) => {
    // Android WebView sometimes emits a synthetic pointercancel during touch
    // dragging; touchmove/touchend handle completion safely once touchstart
    // has prevented native scrolling.
    if (e && e.pointerType === 'touch' && activeTouchDrag) return;
    if (!isDragging) return;
    isDragging = false;
    activeTouchDrag = false;
    resizer.classList.remove('ai-pane-resizer--dragging');
    document.body.classList.remove('ai-resizing');
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;
    if (activePointerId !== null && resizer.releasePointerCapture) {
      try { resizer.releasePointerCapture(activePointerId); } catch (_) { }
    }
    activePointerId = null;
    cleanupListeners();
    if (hasMoved && lastDragWidth >= MIN_AI_SIDEBAR_WIDTH) {
      persistWidth(lastDragWidth);
    } else {
      persistWidth(currentSavedWidth);
    }
    hasMoved = false;
  };

  const onDragStart = (clientX, pointerId, e, isTouch = false) => {
    if (isDragging) return;
    if (e && e.cancelable) e.preventDefault();
    isDragging = true;
    activeTouchDrag = !!isTouch;
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = true;
    hasMoved = false;
    lastDragWidth = 0;
    startX = clientX;
    startWidth = sidebar.offsetWidth || (sidebar.getBoundingClientRect().width / getEffectiveZoom()) || getSavedAiSidebarWidth();
    activePointerId = (!isTouch && pointerId !== undefined) ? pointerId : null;

    resizer.classList.add('ai-pane-resizer--dragging');
    document.body.classList.add('ai-resizing');

    if (activePointerId !== null && resizer.setPointerCapture) {
      try { resizer.setPointerCapture(activePointerId); } catch (_) { }
    }

    window.addEventListener('pointermove', onGlobalPointerMove, { passive: false });
    window.addEventListener('pointerup', onDragEnd);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('touchmove', onGlobalTouchMove, { passive: false });
    window.addEventListener('touchend', onDragEnd);
    window.addEventListener('touchcancel', onDragEnd);
    window.addEventListener('mousemove', onGlobalPointerMove);
    window.addEventListener('mouseup', onDragEnd);
  };

  resizer.addEventListener('pointerdown', (e) => {
    const isTouch = e.pointerType === 'touch';
    onDragStart(e.clientX, e.pointerId, e, isTouch);
  });

  resizer.addEventListener('touchstart', (e) => {
    // Must prevent default BEFORE early-returning on isDragging (pointerdown
    // fires first and sets isDragging=true, so skipping preventDefault here
    // lets Android WebView hijack the swipe and cancel the drag).
    if (e.cancelable) e.preventDefault();
    activeTouchDrag = true;
    if (isDragging) return;
    if (e.touches && e.touches[0]) {
      onDragStart(e.touches[0].clientX, undefined, e, true);
    }
  }, { passive: false });

  resizer.addEventListener('mousedown', (e) => {
    onDragStart(e.clientX, undefined, e, false);
  });

  resizer.addEventListener('dblclick', () => {
    persistWidth(DEFAULT_AI_SIDEBAR_WIDTH);
    showToast(`Conversations pane reset to ${DEFAULT_AI_SIDEBAR_WIDTH}px`, 'info');
  });

  const onWindowResize = () => {
    clampCurrentWidth();
  };
  window.addEventListener('resize', onWindowResize);

  let resizeObserver = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      clampCurrentWidth();
    });
    resizeObserver.observe(splitContainer);
  }

  activeAiResizerCleanup = () => {
    cleanupListeners();
    window.removeEventListener('resize', onWindowResize);
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch (_) { }
      resizeObserver = null;
    }
    document.body.classList.remove('ai-resizing');
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;
  };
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
      <div style="padding:32px 20px;text-align:center;color:var(--wa-text-2, #8696a0);font-size:13px;line-height:1.6;">
        <span class="material-symbols-outlined"
              style="font-size:40px;color:var(--wa-icon, #54656f);display:block;margin-bottom:12px;">lock</span>
        <strong style="display:block;color:var(--wa-text, #e9edef);font-size:14px;margin-bottom:6px;">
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
                  height:100%;gap:10px;color:var(--wa-text-2, #8696a0);font-size:13px;text-align:center;padding:24px;">
        <span class="material-symbols-outlined" style="font-size:38px;color:var(--wa-icon, #54656f);">lock</span>
        <span>No access to this conversation.</span>
      </div>`;
  }
}

async function loadConversations() {
  const myConvosSeq = ++loadConvosSeq;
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
  if (myConvosSeq !== loadConvosSeq || !isAiScreenActive()) return;
  conversationsForbidden = false;
  noAccessRendered = false;
  const nowConvoMs = Date.now();
  const normP = p => String(p || '').replace(/[^\d]/g, '');
  for (const [k, entry] of recentWsConvos.entries()) {
    if (!entry || entry.expiresAt <= nowConvoMs) {
      recentWsConvos.delete(k);
      continue;
    }
    const existing = convos.find(c => normP(c.phone) === k || (c.real_phone && normP(c.real_phone) === k));
    if (existing) {
      if ((Number(existing.last_message_at || 0) >= Number(entry.convo.last_message_at || 0))) {
        recentWsConvos.delete(k);
      }
    } else {
      convos = [entry.convo, ...convos];
    }
  }
  cachedConvos = convos;
  try { sessionStorage.setItem('rms_ai_convos_cache', JSON.stringify(convos.slice(0, 60))); } catch (_) { }

  // Extract active staged/pending bills for WhatsApp Hub
  const pendingBills = [];
  for (const c of convos) {
    const staged = c.staged_order;
    const stage = String(c.order_stage || '').toUpperCase();
    const stgStatus = String(staged?.status || '').toUpperCase();
    const isClosed = stage === 'CANCELLED' || stage === 'FULFILLED' || stgStatus === 'CANCELLED' || stgStatus === 'FULFILLED';
    if (!isClosed && (c.staged_order_id || staged)) {
      pendingBills.push({
        phone: c.phone,
        customerName: c.customer_name || 'WhatsApp Guest',
        orderId: c.staged_order_id || staged?.order_id || '',
        orderStage: stage,
        receiptUrl: c.receipt_url || '',
        needsHandover: !!c.needs_handover,
        stagedOrder: staged || null,
        lastMessageText: c.last_message_text || '',
        lastMessageAt: c.last_message_at || 0
      });
    }
  }
  cachedPendingBills = pendingBills;

  // Update Sidebar Tab Count Badges & Global Nav Unread Badge
  const totalUnread = convos.reduce((sum, c) => sum + (Number(c?.unread_count) || 0), 0);
  if (typeof window.rmsUpdateAiNavUnreadBadge === 'function') {
    window.rmsUpdateAiNavUnreadBadge(totalUnread);
  }
  const chatsBadge = document.getElementById('wa-chats-count-badge');
  if (chatsBadge) {
    chatsBadge.textContent = totalUnread > 0 ? `${totalUnread} unread` : String(convos.length);
    chatsBadge.style.background = totalUnread > 0 ? 'rgba(0,0,0,0.28)' : 'var(--wa-tab-badge-active-bg, rgba(0,0,0,0.25))';
  }
  const billsBadge = document.getElementById('wa-bills-count-badge');
  if (billsBadge) billsBadge.textContent = String(pendingBills.length);
  const pulseDot = document.getElementById('wa-bills-pulse-dot');
  const hasUrgentBill = pendingBills.some(b => b.orderStage === 'PAYMENT_SUBMITTED' || b.orderStage === 'AWAITING_CHARGES');
  if (pulseDot) pulseDot.style.display = hasUrgentBill ? 'block' : 'none';
  updateWaBillFilterCounts(pendingBills);

  // Check if user tapped a WhatsApp notification or Call banner to jump straight to a chat
  let pendingJumpPhone = '';
  try {
    pendingJumpPhone = sessionStorage.getItem('rms_wa_open_phone') || '';
    if (pendingJumpPhone) sessionStorage.removeItem('rms_wa_open_phone');
  } catch (_) { }
  if (pendingJumpPhone && convos.length > 0) {
    const cleanTarget = pendingJumpPhone.replace(/[^\d]/g, '');
    const match = convos.find(c =>
      c.phone === pendingJumpPhone ||
      (cleanTarget && (String(c.phone || '').replace(/[^\d]/g, '') === cleanTarget || String(c.real_phone || '').replace(/[^\d]/g, '') === cleanTarget))
    );
    if (match && match.phone) {
      currentPhone = match.phone;
      renderedChatPhone = null;
      cachedMsgs = [];
      resetTranscriptState();
      resetInChatSearchState({ keepBarClosed: true });
      resetActiveStagingUI();
      setMobileChatOpen(true);
    }
  }

  // Update Header Bank Pill
  updateWaBankPill();

  // If Pending Bills view is active, update its list
  if (waActiveSidebarTab === 'bills') {
    renderPendingBillsList(cachedPendingBills);
  }

  if (convos.length === 0) {
    currentPhone = null;
    renderedChatPhone = null;
    cachedMsgs = [];
    resetTranscriptState();
    resetInChatSearchState({ keepBarClosed: true });
    resetActiveStagingUI();
    setMobileChatOpen(false);
    renderConversationList(convos);
    return;
  }

  // Select the first conversation if none is chosen (or previous selection vanished),
  // AND whenever revisiting #/ai ensure the active chat's transcript paints immediately
  // anchored at the lowest / newest message.
  if (!currentPhone || !convos.some(c => c.phone === currentPhone)) {
    currentPhone = convos[0].phone;
    renderedChatPhone = null;
    cachedMsgs = [];
    resetTranscriptState();
    resetInChatSearchState({ keepBarClosed: true });
    resetActiveStagingUI();
  }

  const msgListEl = document.getElementById('ai-message-list');
  const needsRenderForPhone = !!currentPhone && (
    renderedChatPhone !== currentPhone ||
    !msgListEl ||
    msgListEl.dataset.renderedPhone !== currentPhone
  );
  if (needsRenderForPhone) {
    loadConversation(currentPhone, false, { forceScrollBottom: true });
  }

  renderConversationList(convos);
}

function conversationMatchesSearch(c, queryLower) {
  if (!queryLower) return true;
  const ident = conversationIdentity(c);
  if ((ident.title || '').toLowerCase().includes(queryLower)) return true;
  if ((ident.name || '').toLowerCase().includes(queryLower)) return true;
  if ((ident.number || '').toLowerCase().includes(queryLower)) return true;
  if ((c.phone || '').toLowerCase().includes(queryLower)) return true;
  if ((c.display_phone || '').toLowerCase().includes(queryLower)) return true;
  if ((c.real_phone || '').toLowerCase().includes(queryLower)) return true;
  if ((c.last_message_text || '').toLowerCase().includes(queryLower)) return true;
  if ((c.handover_reason || '').toLowerCase().includes(queryLower)) return true;
  if ((c.staged_order_id || '').toLowerCase().includes(queryLower)) return true;
  if ((c.staged_order?.table_label || '').toLowerCase().includes(queryLower)) return true;
  if (Array.isArray(c.staged_order?.items)) {
    for (const it of c.staged_order.items) {
      if ((it?.name || '').toLowerCase().includes(queryLower)) return true;
    }
  }
  if (Array.isArray(c.orders)) {
    for (const o of c.orders) {
      if ((o?.order_id || '').toLowerCase().includes(queryLower)) return true;
    }
  }
  if (waChatsServerSearchResults.has(c.phone)) return true;
  return false;
}

function formatChatListTime(ts) {
  if (!ts) return '';
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const ms = n > 1e12 ? n : n * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const todayMid = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yestMid = todayMid - 86400000;
  const msgMid = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (msgMid === todayMid) {
    try {
      return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    } catch (_) {
      return '';
    }
  }
  if (msgMid === yestMid) return 'Yesterday';
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function renderConversationList(convos) {
  const listEl = document.getElementById('ai-conversation-list');
  if (!listEl) return;

  const list = Array.isArray(convos) ? convos : [];
  if (list.length === 0) {
    listEl.innerHTML = '<div style="padding:32px 16px;text-align:center;color:var(--wa-text-2, #8696a0);font-size:13px;">No conversations found.</div>';
    return;
  }

  const q = waChatsSearch.trim().toLowerCase();
  const filtered = q ? list.filter(c => conversationMatchesSearch(c, q)) : list;

  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="padding:32px 16px;text-align:center;color:var(--wa-text-2, #8696a0);font-size:12.5px;">No chats match "${escapeHtml(waChatsSearch)}".</div>`;
    return;
  }

  listEl.innerHTML = filtered.map(c => {
    const ident = conversationIdentity(c);
    const hasBoth = ident.hasName && !!ident.number;
    const namePart = escapeHtml(ident.hasName ? ident.name : (ident.number || 'WhatsApp Guest'));
    const phoneBadge = hasBoth
      ? `<span style="color:var(--wa-accent, #00a884);font-size:11.5px;font-weight:600;background:rgba(0,168,132,0.12);padding:1px 6px;border-radius:4px;flex-shrink:0;">${escapeHtml(ident.number)}</span>`
      : '';
    const formatPreviewSnippet = (raw) => {
      const txt = String(raw || '').trim();
      if (!txt) return 'No messages yet';
      if (txt === '[Payment Receipt Screenshot]') return '🧾 Payment receipt uploaded';
      if (txt === '[Photo]' || txt === '[Image]') return '📷 Photo';
      if (txt === '[Voice Note]' || txt === '[Audio]') return '🎤 Voice message';
      if (txt === '[Document]') return '📄 Document';
      if (txt === '[Video]') return '🎥 Video';
      return txt;
    };
    const serverHit = q ? waChatsServerSearchResults.get(c.phone) : null;
    const lastTextLower = (c.last_message_text || '').toLowerCase();
    const showMatchSnippet = serverHit && serverHit.text && !lastTextLower.includes(q);
    const unreadCount = Math.max(0, Number(c.unread_count || 0));
    const hasUnread = unreadCount > 0;
    const outCheckHtml = (!showMatchSnippet && c.last_message_is_from_me && !hasUnread && c.last_message_text)
      ? '<span class="material-symbols-outlined" style="font-size:14px;color:var(--wa-info, #53bdeb);vertical-align:middle;margin-right:3px;">done_all</span>'
      : '';
    const subText = showMatchSnippet
      ? `<span style="color:var(--wa-accent, #00a884);font-weight:700;">Match:</span> ${escapeHtml(serverHit.text)}`
      : `${outCheckHtml}${escapeHtml(formatPreviewSnippet(c.last_message_text))}`;
    const needsStaff = !!c.needs_handover;
    const isActive = c.phone === currentPhone;

    // A chat waiting on a person has to be impossible to miss. A coloured row
    // alone reads as "unread", which is a different problem — the amber edge,
    // the raised icon and the explicit "NEEDS STAFF" line say what it is and
    // what to do about it.
    const rowStyle = needsStaff
      ? `padding:12px 16px;border-bottom:1px solid var(--wa-divider, #202c33);cursor:pointer;display:flex;align-items:center;gap:12px;
         background:${isActive ? 'var(--wa-amber-bg-strong, #3a2f22)' : 'var(--wa-handover-bg, rgba(245,158,11,0.10))'};
         box-shadow:inset 4px 0 0 var(--wa-amber, #F59E0B);transition:background 0.15s;`
      : `padding:12px 16px;border-bottom:1px solid var(--wa-divider, #202c33);cursor:pointer;display:flex;align-items:center;gap:12px;
         background:${isActive ? 'var(--wa-row-active, #2a3942)' : 'transparent'};transition:background 0.15s;`;

    const avatar = needsStaff
      ? `<div style="width:40px;height:40px;border-radius:50%;background:rgba(245,158,11,0.2);border:1px solid rgba(245,158,11,0.55);
                display:flex;align-items:center;justify-content:center;color:var(--wa-amber, #F59E0B);flex-shrink:0;position:relative;">
           <span class="material-symbols-outlined" style="font-size:22px;">support_agent</span>
           <span class="handover-dot" style="position:absolute;top:-2px;right:-2px;width:12px;height:12px;border-radius:50%;
                background:var(--wa-amber, #F59E0B);border:2px solid var(--wa-bg, #111b21);"></span>
         </div>`
      : `<div style="width:40px;height:40px;border-radius:50%;background:var(--wa-surface-2, #2a3942);display:flex;align-items:center;justify-content:center;color:var(--wa-text-2, #8696a0);flex-shrink:0;">
           <span class="material-symbols-outlined" style="font-size:22px;">person</span>
         </div>`;

    const handoverBanner = needsStaff
      ? `<div style="display:flex;align-items:center;gap:6px;margin-top:6px;">
           <span class="material-symbols-outlined"
                 style="font-size:14px;color:var(--wa-amber, #F59E0B);">priority_high</span>
           <span style="font-size:11px;font-weight:800;letter-spacing:0.4px;color:var(--wa-amber, #F59E0B);
                        text-transform:uppercase;">Needs staff</span>
           <span style="font-size:11.5px;color:var(--wa-amber-soft, #c9a227);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
             ${escapeHtml(c.handover_reason || 'Assistant asked for a staff member')}
           </span>
         </div>`
      : '';

    // Only count successful orders where payment was confirmed and/or delivered/fulfilled
    // (never cancelled, failed, refunded, or stalled unconfirmed orders).
    const successfulOrders = Array.isArray(c.successful_orders)
      ? c.successful_orders
      : (Array.isArray(c.orders) ? c.orders.filter(o => o && o.is_successful === true) : []);
    const orderLine = successfulOrders.length
      ? `<div style="display:flex;align-items:center;gap:6px;margin-top:5px;font-size:11.5px;color:var(--wa-text-2, #8696a0);">
           <span class="material-symbols-outlined" style="font-size:13px;">receipt_long</span>
           <span>${successfulOrders.length} order${successfulOrders.length > 1 ? 's' : ''}:
             <strong style="color:var(--wa-accent, #00a884);">${escapeHtml(successfulOrders[0].order_id)}</strong>
             ${formatCurrency(successfulOrders[0].total)}
             ${successfulOrders.length > 1 ? `+${successfulOrders.length - 1} more` : ''}
           </span>
         </div>`
      : '';

    const lastTimeLabel = formatChatListTime(c.last_message_at);
    const unreadPillHtml = hasUnread
      ? `<span class="ai-convo-unread-badge" style="min-width:20px;height:20px;padding:0 6px;border-radius:999px;background:var(--wa-accent, #00a884);color:var(--wa-on-accent, #111b21);font-size:11px;font-weight:800;display:inline-flex;align-items:center;justify-content:center;line-height:1;flex-shrink:0;">${unreadCount > 99 ? '99+' : unreadCount}</span>`
      : '';
    const stageBadge = (c.order_stage === 'AWAITING_CHARGES')
      ? '<span style="font-size:9.5px;font-weight:800;padding:2px 5px;border-radius:4px;background:rgba(245,158,11,0.25);color:var(--wa-amber, #F59E0B);">ADD CHARGES</span>'
      : (c.order_stage === 'AWAITING_PAYMENT')
        ? '<span style="font-size:9.5px;font-weight:800;padding:2px 5px;border-radius:4px;background:rgba(59,130,246,0.25);color:var(--wa-blue-text, #60A5FA);">AWAITING PAYMENT</span>'
        : (c.order_stage === 'PAYMENT_SUBMITTED')
          ? '<span style="font-size:9.5px;font-weight:800;padding:2px 5px;border-radius:4px;background:rgba(0,168,132,0.25);color:var(--wa-accent, #00a884);">VERIFY PAYMENT</span>'
          : '';
    const modeBadge = `<span style="font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;flex-shrink:0;background:${c.handling_state === 'AI_HANDLING' ? 'rgba(0,168,132,0.18)' : 'rgba(245,158,11,0.18)'};color:${c.handling_state === 'AI_HANDLING' ? 'var(--wa-accent, #00a884)' : 'var(--wa-amber, #F59E0B)'};">${c.handling_state === 'AI_HANDLING' ? 'AI' : 'STAFF'}</span>`;

    return `
    <div class="ai-convo-item ${isActive ? 'active' : ''} ${needsStaff ? 'needs-handover' : ''} ${hasUnread ? 'has-unread' : ''}"
         data-phone="${escapeHtml(c.phone)}" style="${rowStyle}">
      ${avatar}
      <div style="flex:1;min-width:0;">
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:3px;gap:8px;">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;flex:1;">
            <span style="color:var(--wa-text, #e9edef);font-weight:${hasUnread ? '700' : '600'};font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${namePart}</span>
            ${phoneBadge}
          </div>
          ${lastTimeLabel ? `<span class="ai-convo-time" style="font-size:11.5px;font-weight:${hasUnread ? '700' : '500'};color:${hasUnread ? 'var(--wa-accent, #00a884)' : (needsStaff ? 'var(--wa-amber, #F59E0B)' : 'var(--wa-text-2, #8696a0)')};white-space:nowrap;flex-shrink:0;">${escapeHtml(lastTimeLabel)}</span>` : ''}
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <div class="ai-convo-preview" style="font-size:12.5px;font-weight:${hasUnread ? '600' : '400'};color:${hasUnread ? 'var(--wa-text, #e9edef)' : 'var(--wa-text-2, #8696a0)'};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0;">
            ${subText}
          </div>
          <div style="display:flex;align-items:center;gap:5px;flex-shrink:0;">
            ${unreadPillHtml}
            ${stageBadge}
            ${modeBadge}
          </div>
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
          ? 'var(--wa-handover-bg, rgba(245,158,11,0.10))'
          : 'transparent';
      });
      el.classList.add('active');
      el.style.background = el.classList.contains('needs-handover') ? 'var(--wa-amber-bg-strong, #3a2f22)' : 'var(--wa-row-active, #2a3942)';
      const targetPhone = el.dataset.phone;
      const clickedConvo = (cachedConvos || []).find(c => c.phone === targetPhone);
      if (clickedConvo && Number(clickedConvo.unread_count || 0) > 0) {
        el.classList.remove('has-unread');
        el.querySelector('.ai-convo-unread-badge')?.remove();
      }
      if (currentPhone !== targetPhone) {
        // A different chat has its own "unseen" set; keeping the old one would
        // highlight this conversation's history as if it had just arrived.
        renderedChatPhone = null;
        cachedMsgs = [];
        resetTranscriptState();
        resetActiveStagingUI();
      }
      resetInChatSearchState({ keepBarClosed: true });
      currentPhone = targetPhone;
      setMobileChatOpen(true);
      loadConversation(currentPhone, false, { forceScrollBottom: true });
    });
  });
}

function matchesWaBillFilter(bill, filter) {
  if (!bill) return false;
  switch (filter) {
    case 'needs_fee':
      return bill.orderStage === 'AWAITING_CHARGES';
    case 'awaiting_payment':
      return bill.orderStage === 'AWAITING_PAYMENT';
    case 'receipt_uploaded':
      return bill.orderStage === 'PAYMENT_SUBMITTED' || (!!bill.receiptUrl && bill.orderStage !== 'CONFIRMED');
    case 'confirmed':
      return bill.orderStage === 'CONFIRMED';
    case 'all':
    default:
      return true;
  }
}

function updateWaBillFilterCounts(bills) {
  const list = Array.isArray(bills) ? bills : [];
  document.querySelectorAll('#wa-bills-filter-bar .wa-bill-filter-chip').forEach(chip => {
    const filter = chip.dataset.filter || 'all';
    const badge = chip.querySelector('.wa-filter-count');
    if (!badge) return;
    let count = 0;
    for (const b of list) {
      if (matchesWaBillFilter(b, filter)) count++;
    }
    badge.textContent = String(count);
    badge.style.display = count > 0 ? 'inline-flex' : 'none';
    badge.style.alignItems = 'center';
    badge.style.justifyContent = 'center';
  });
}

function renderPendingBillsList(bills) {
  const container = document.getElementById('ai-pending-bills-list');
  if (!container) return;

  updateWaBillFilterCounts(bills);

  let filtered = (bills || []).filter(b => matchesWaBillFilter(b, waBillFilter));

  if (waBillsSearch) {
    const q = waBillsSearch.toLowerCase().trim();
    filtered = filtered.filter(b =>
      b.orderId.toLowerCase().includes(q) ||
      b.customerName.toLowerCase().includes(q) ||
      b.phone.toLowerCase().includes(q) ||
      (b.stagedOrder?.table_label || '').toLowerCase().includes(q)
    );
  }

  if (filtered.length === 0) {
    container.innerHTML = `
      <div style="padding:32px 14px; text-align:center; color:var(--wa-text-2, #8696a0); font-size:12.5px;">
        <span class="material-symbols-outlined" style="font-size:36px; color:var(--wa-text-2, #3b4a54); margin-bottom:8px; display:block;">receipt_long</span>
        No WhatsApp pending bills matching this filter.
      </div>`;
    return;
  }

  container.innerHTML = filtered.map(b => {
    const staged = b.stagedOrder || {};
    const total = Number(staged.total || 0);
    const orderType = String(staged.order_type || (staged.table_label?.startsWith('Delivery:') ? 'DELIVERY' : 'DINE_IN')).toUpperCase();
    const isDelivery = orderType === 'DELIVERY' || (staged.table_label || '').toLowerCase().startsWith('delivery:');
    const isWalkIn = orderType === 'WALK_IN' || orderType === 'TAKEAWAY';

    let typeBadge = '';
    if (isDelivery) {
      typeBadge = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(0,168,132,0.18); color:var(--wa-accent, #00a884);">🛵 DELIVERY</span>`;
    } else if (isWalkIn) {
      typeBadge = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(59,130,246,0.18); color:var(--wa-blue-text, #60A5FA);">🛍️ PICKUP</span>`;
    } else {
      typeBadge = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(168,85,247,0.18); color:var(--wa-purple, #C084FC);">🍽️ ${escapeHtml(staged.table_label || 'DINE-IN')}</span>`;
    }

    let statusPill = '';
    let quickActionBtn = '';
    const oidAttr = `data-order-id="${escapeHtml(b.orderId)}"`;
    if (b.orderStage === 'AWAITING_CHARGES') {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(245,158,11,0.22); color:var(--wa-amber, #F59E0B);">⚠️ Needs Fee</span>`;
      quickActionBtn = `<button type="button" class="btn-bill-action" data-action="fee" ${oidAttr} data-phone="${escapeHtml(b.phone)}" style="padding:5px 11px; font-size:11px; font-weight:700; border-radius:7px; background:var(--wa-amber, #F59E0B); color:var(--wa-on-accent, #111b21); border:none; cursor:pointer;">Set Fee &amp; Send</button>`;
    } else if (b.orderStage === 'PAYMENT_SUBMITTED' || b.receiptUrl) {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(0,168,132,0.22); color:var(--wa-accent, #00a884); display:inline-flex; align-items:center; gap:4px;"><span style="width:6px; height:6px; border-radius:50%; background:var(--wa-accent, #00a884); display:inline-block;"></span> Verify Receipt</span>`;
      quickActionBtn = `<button type="button" class="btn-bill-action" data-action="verify" ${oidAttr} data-phone="${escapeHtml(b.phone)}" style="padding:5px 11px; font-size:11px; font-weight:700; border-radius:7px; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); border:none; cursor:pointer;">Verify Now</button>`;
    } else if (b.orderStage === 'AWAITING_PAYMENT') {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(59,130,246,0.2); color:var(--wa-blue-text, #60A5FA);">⏳ Awaiting Transfer</span>`;
      quickActionBtn = `<button type="button" class="btn-bill-action" data-action="resend" ${oidAttr} data-phone="${escapeHtml(b.phone)}" style="padding:5px 11px; font-size:11px; font-weight:700; border-radius:7px; background:var(--wa-surface, #202c33); color:var(--wa-text, #e9edef); border:none; cursor:pointer;">Confirm / Bill</button>`;
    } else if (b.orderStage === 'CONFIRMED') {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(34,197,94,0.2); color:var(--wa-green-text, #4ade80);">🍳 Paid · In Kitchen</span>`;
      quickActionBtn = isDelivery
        ? `<button type="button" class="btn-bill-action" data-action="rider" ${oidAttr} data-phone="${escapeHtml(b.phone)}" style="padding:5px 11px; font-size:11px; font-weight:700; border-radius:7px; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); border:none; cursor:pointer;">Dispatch / Rider</button>`
        : `<button type="button" class="btn-bill-action" data-action="fulfill" ${oidAttr} data-phone="${escapeHtml(b.phone)}" style="padding:5px 11px; font-size:11px; font-weight:700; border-radius:7px; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); border:none; cursor:pointer;" title="Mark order as served/collected">✓ Mark Fulfilled</button>`;
    }

    const itemsSummary = (staged.items || []).map(it => `${it.quantity}x ${it.name}`).join(', ') || 'Order items loading...';
    const isSelected = b.phone === currentPhone;

    return `
      <div class="wa-bill-card" data-phone="${escapeHtml(b.phone)}" style="background:${isSelected ? 'var(--wa-surface, #202c33)' : 'var(--wa-card, #182229)'}; border:1px solid ${isSelected ? 'var(--wa-accent, #00a884)' : 'var(--wa-border-soft, #2a3942)'}; border-radius:10px; padding:10px 12px; cursor:pointer; display:flex; flex-direction:column; gap:6px; transition:border 0.15s, background 0.15s;">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div style="display:flex; align-items:center; gap:6px;">
            <strong style="color:var(--wa-accent, #00a884); font-size:13px;">#${escapeHtml(b.orderId || 'PENDING')}</strong>
            ${typeBadge}
          </div>
          <div>${statusPill}</div>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:baseline;">
          <div style="font-size:12.5px; font-weight:600; color:var(--wa-text, #e9edef); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:180px;">${escapeHtml(b.customerName)}</div>
          <div style="font-size:11px; color:var(--wa-text-2, #8696a0);">${escapeHtml(b.phone)}</div>
        </div>
        <div style="font-size:11.5px; color:var(--wa-icon, #aebac1); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtml(itemsSummary)}">
          ${escapeHtml(itemsSummary)}
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; padding-top:4px; border-top:1px solid var(--wa-divider, #222d34); margin-top:2px;">
          <div style="font-size:13px; font-weight:800; color:var(--wa-text, #e9edef);">
            ${formatCurrency(total)}
          </div>
          <div style="display:flex; gap:6px; align-items:center;">
            ${quickActionBtn}
          </div>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.wa-bill-card').forEach(card => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.btn-bill-action')) return;
      const phone = card.dataset.phone;
      if (phone) {
        if (currentPhone !== phone) {
          renderedChatPhone = null;
          cachedMsgs = [];
          resetTranscriptState();
          resetActiveStagingUI();
        }
        resetInChatSearchState({ keepBarClosed: true });
        currentPhone = phone;
        setMobileChatOpen(true);
        loadConversation(phone, false, { forceScrollBottom: true });
        container.querySelectorAll('.wa-bill-card').forEach(c => {
          c.style.background = c.dataset.phone === phone ? 'var(--wa-surface, #202c33)' : 'var(--wa-card, #182229)';
          c.style.borderColor = c.dataset.phone === phone ? 'var(--wa-accent, #00a884)' : 'var(--wa-border-soft, #2a3942)';
        });
      }
    });
  });

  container.querySelectorAll('.btn-bill-action').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const action = btn.dataset.action;
      const phone = btn.dataset.phone;
      const orderId = btn.dataset.orderId;

      if (action === 'fulfill' && orderId) {
        btn.disabled = true;
        btn.textContent = 'Completing...';
        try {
          await fulfillOrder(orderId);
          showToast(`Order #${orderId} marked as fulfilled!`, 'success');
          await loadConversations();
          if (phone && currentPhone === phone) {
            await loadConversation(phone, false, { forceScrollBottom: true });
          }
        } catch (err) {
          showToast(err?.message || 'Failed to mark order as fulfilled', 'error');
          btn.disabled = false;
          btn.textContent = '✓ Mark Fulfilled';
        }
        return;
      }

      if (phone) {
        const stepMap = { fee: 'bill', verify: 'payment', resend: 'payment', rider: 'dispatch' };
        const desiredStep = stepMap[action] || null;
        if (currentPhone !== phone) {
          renderedChatPhone = null;
          cachedMsgs = [];
          resetTranscriptState();
          resetActiveStagingUI();
        }
        resetInChatSearchState({ keepBarClosed: true });
        currentPhone = phone;
        pendingAutoOpenOrderModal = { phone, orderId: orderId || '', step: desiredStep };
        setMobileChatOpen(true);
        const alreadyLoaded = cachedConvos.find(c => c.phone === phone && c.staged_order);
        if (alreadyLoaded) {
          loadConversation(phone, false, { forceScrollBottom: true });
        } else {
          await loadConversations();
          await loadConversation(phone, false, { forceScrollBottom: true });
        }
        container.querySelectorAll('.wa-bill-card').forEach(c => {
          c.style.background = c.dataset.phone === phone ? 'var(--wa-surface, #202c33)' : 'var(--wa-card, #182229)';
          c.style.borderColor = c.dataset.phone === phone ? 'var(--wa-accent, #00a884)' : 'var(--wa-border-soft, #2a3942)';
        });
      }
    });
  });
}

async function openWhatsAppZReportModal() {
  let modal = document.getElementById('wa-zreport-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'wa-zreport-modal';
    modal.style.cssText = 'position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.7); backdrop-filter:blur(4px); z-index:1100; display:flex; align-items:center; justify-content:center; padding:16px;';
    document.body.appendChild(modal);
  }

  modal.style.display = 'flex';
  modal.innerHTML = `
    <div style="background:var(--wa-bg, #111b21); border:1px solid var(--wa-divider, #222d34); border-radius:14px; max-width:480px; width:100%; max-height:90vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 12px 36px rgba(0,0,0,0.6);">
      <div style="padding:16px 20px; border-bottom:1px solid var(--wa-divider, #222d34); background:var(--wa-surface, #202c33); display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined" style="color:var(--wa-accent, #00a884); font-size:24px;">receipt_long</span>
          <div>
            <h3 style="margin:0; font-size:15px; font-weight:800; color:var(--wa-text, #e9edef);">WhatsApp AI Channel Z-Report</h3>
            <div style="font-size:11px; color:var(--wa-text-2, #8696a0);">Dedicated Online Orders Financial Shift Close</div>
          </div>
        </div>
        <button type="button" id="btn-close-wa-zreport" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; padding:4px;" title="Close">
          <span class="material-symbols-outlined" style="font-size:20px;">close</span>
        </button>
      </div>
      <div id="wa-zreport-content" style="padding:20px; overflow-y:auto; flex:1; display:flex; flex-direction:column; gap:14px;">
        <div style="display:flex; justify-content:center; padding:40px 0;"><div class="spinner"></div></div>
      </div>
    </div>
  `;

  modal.querySelector('#btn-close-wa-zreport').addEventListener('click', () => {
    modal.style.display = 'none';
  });

  const content = modal.querySelector('#wa-zreport-content');
  try {
    const summary = await api.get('/ai/z-report-summary');
    const waBank = settingsStore.getBankDetails('WHATSAPP') || {};
    const restBank = settingsStore.getBankDetails('RESTAURANT') || {};
    const bankName = waBank.bankName || restBank.bankName || 'Not Set';
    const acctNum = waBank.accountNumber || restBank.accountNumber || 'Not Set';
    const acctName = waBank.accountName || restBank.accountName || 'UJ Kitchen & Bar';

    const startTimeStr = summary.start_time_ms ? new Date(summary.start_time_ms).toLocaleString() : 'Current Shift';

    content.innerHTML = `
      <!-- Channel Notice -->
      <div style="background:rgba(0,168,132,0.1); border:1px solid rgba(0,168,132,0.3); border-radius:10px; padding:10px 14px; display:flex; align-items:center; gap:10px; font-size:12px; color:var(--wa-text, #e9edef);">
        <span class="material-symbols-outlined" style="color:var(--wa-accent, #00a884); font-size:20px;">verified</span>
        <div><strong>Channel Mode:</strong> 100% Direct Bank Transfer. Cash &amp; Physical Card are strictly prohibited (₦0.00).</div>
      </div>

      <!-- Pre-Bill Banking -->
      <div style="background:var(--wa-card, #182229); border:1px solid var(--wa-border-soft, #2a3942); border-radius:10px; padding:12px 14px;">
        <div style="font-size:11px; text-transform:uppercase; font-weight:700; color:var(--wa-text-2, #8696a0); margin-bottom:4px;">Receiving Bank Account:</div>
        <div style="font-size:13px; font-weight:700; color:var(--wa-accent, #00a884);">${escapeHtml(bankName)} — ${escapeHtml(acctNum)}</div>
        <div style="font-size:11.5px; color:var(--wa-text-2, #8696a0);">(${escapeHtml(acctName)})</div>
      </div>

      <!-- Summary Stats -->
      <div style="background:var(--wa-card, #182229); border:1px solid var(--wa-border-soft, #2a3942); border-radius:10px; padding:14px; display:flex; flex-direction:column; gap:8px;">
        <div style="display:flex; justify-content:space-between; font-size:12px; color:var(--wa-text-2, #8696a0); border-bottom:1px solid var(--wa-divider, #222d34); padding-bottom:6px;">
          <span>Shift Window:</span>
          <span style="color:var(--wa-text, #e9edef);">${escapeHtml(startTimeStr)} → Now</span>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:var(--wa-text-2, #8696a0);">
          <span>Total Online Orders:</span>
          <strong style="color:var(--wa-text, #e9edef); font-size:13px;">${summary.order_count || 0}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>Restaurant Food Sales:</span>
          <strong style="color:var(--wa-text, #e9edef);">${formatCurrency(summary.food_sales || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>Bar &amp; Grill Drinks Sales:</span>
          <strong style="color:var(--wa-text, #e9edef);">${formatCurrency(summary.bar_sales || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>Delivery Fees Collected:</span>
          <strong style="color:var(--wa-accent, #00a884);">+${formatCurrency(summary.delivery_fees || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>Packaging Fees Collected:</span>
          <strong style="color:var(--wa-accent, #00a884);">+${formatCurrency(summary.packaging_fees || 0)}</strong>
        </div>
        ${(summary.other_fees > 0) ? `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>Other Charges / Fees:</span>
          <strong style="color:var(--wa-accent, #00a884);">+${formatCurrency(summary.other_fees)}</strong>
        </div>` : ''}
        ${(summary.tax_total > 0) ? `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>VAT Included:</span>
          <strong style="color:var(--wa-text, #e9edef);">${formatCurrency(summary.tax_total)}</strong>
        </div>` : ''}
        ${(summary.refunds_total > 0) ? `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>Gross Transfers Collected:</span>
          <strong style="color:var(--wa-text, #e9edef);">${formatCurrency(summary.gross_sales || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-danger, #ea4335);">
          <span>Refunds Issued:</span>
          <strong>-${formatCurrency(summary.refunds_total)}</strong>
        </div>` : ''}
        <div style="height:1px; background:var(--wa-surface-2, #2a3942); margin:4px 0;"></div>
        <div style="display:flex; justify-content:space-between; font-size:14px; font-weight:800; color:var(--wa-text, #e9edef);">
          <span>Net Sales Total:</span>
          <span style="color:var(--wa-accent, #00a884); font-size:16px;">${formatCurrency(summary.net_sales || 0)}</span>
        </div>
      </div>

      <!-- Payment Tender Breakdown -->
      <div style="background:var(--wa-card, #182229); border:1px solid var(--wa-border-soft, #2a3942); border-radius:10px; padding:12px 14px; display:flex; flex-direction:column; gap:6px;">
        <div style="font-size:11px; text-transform:uppercase; font-weight:700; color:var(--wa-text-2, #8696a0); margin-bottom:4px;">Payment Method Tenders:</div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:var(--wa-text-3, #d1d7db);">
          <span>Verified Bank Transfers:</span>
          <strong style="color:var(--wa-accent, #00a884);">${formatCurrency(summary.transfers_total || 0)} (100%)</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:var(--wa-text-2, #8696a0);">
          <span>Physical Cash Tendered:</span>
          <span>₦0.00 (Disabled)</span>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:var(--wa-text-2, #8696a0);">
          <span>Card / POS Machine:</span>
          <span>₦0.00 (Disabled)</span>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:var(--wa-green-text, #4ade80); margin-top:2px;">
          <span>Drawer Variance:</span>
          <strong>₦0.00 (BALANCED)</strong>
        </div>
      </div>

      <!-- Action Buttons -->
      <div style="display:flex; gap:10px; margin-top:8px;">
        <button type="button" id="btn-print-wa-zreport" style="flex:1; height:42px; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:8px; color:var(--wa-text, #e9edef); font-size:12.5px; font-weight:700; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-accent, #00a884);">print</span> Print Thermal Report
        </button>
        <button type="button" id="btn-archive-wa-zreport" style="flex:1.3; height:42px; background:var(--wa-accent, #00a884); border:none; border-radius:8px; color:var(--wa-on-accent, #111b21); font-size:12.5px; font-weight:800; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;">save</span> Close Shift &amp; Archive
        </button>
      </div>
    `;

    // Bind Print
    content.querySelector('#btn-print-wa-zreport').addEventListener('click', async () => {
      const rp = await import('../receiptPrinter.js');
      const zObj = {
        workspaceId: 'WHATSAPP',
        reportNumber: Math.floor(Date.now() / 1000) % 1000,
        openedAt: new Date(summary.start_time_ms).toISOString(),
        closedAt: new Date().toISOString(),
        cashierName: 'WhatsApp AI Hub',
        managerName: 'Manager',
        orderCount: summary.order_count || 0,
        grossSales: summary.gross_sales || 0,
        discountTotal: 0,
        refundsTotal: summary.refunds_total || 0,
        netSales: summary.net_sales || 0,
        taxTotal: summary.tax_total || 0,
        grandTotal: summary.net_sales || 0,
        paymentBreakdown: { cash: 0, card: 0, mobile: summary.transfers_total || 0 },
        totalTips: 0
      };
      if (rp.printZReport) {
        const printed = await rp.printZReport(zObj);
        if (printed) {
          showToast('Printing WhatsApp Z-Report...', 'info');
        } else {
          const html = await rp.printZReport({ ...zObj, _returnHtmlOnly: true });
          if (html) {
            const w = window.open('', '_blank', 'width=400,height=800,menubar=no,toolbar=no,location=no');
            if (w) {
              w.document.write(html);
              w.document.close();
            }
          }
          showToast('Opened WhatsApp Z-Report print preview', 'info');
        }
      }
    });

    // Bind Archive
    content.querySelector('#btn-archive-wa-zreport').addEventListener('click', async () => {
      const btn = content.querySelector('#btn-archive-wa-zreport');
      btn.disabled = true;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Archiving...';
      try {
        const payload = {
          id: `zrep_wa_${Date.now()}`,
          reportNumber: Math.floor(Date.now() / 1000) % 1000,
          workspaceId: 'WHATSAPP',
          type: 'Z_REPORT',
          title: 'WHATSAPP CHANNEL END-OF-DAY (Z-REPORT)',
          openedAt: new Date(summary.start_time_ms).toISOString(),
          closedAt: new Date().toISOString(),
          cashierName: 'WhatsApp AI Hub',
          managerName: 'Superadmin Root',
          grossSales: summary.gross_sales || 0,
          discountTotal: 0,
          netSales: summary.net_sales || 0,
          taxTotal: summary.tax_total || 0,
          grandTotal: summary.net_sales || 0,
          orderCount: summary.order_count || 0,
          paymentBreakdown: { cash: 0, card: 0, mobile: summary.transfers_total || 0 },
          actualCash: 0,
          expectedCash: 0,
          variance: 0,
          varianceStatus: 'BALANCED',
          note: 'WhatsApp channel digital close. 100% Bank Transfer.'
        };
        await api.post('/audit/z-report', payload);
        showToast('WhatsApp Shift closed and Z-Report archived successfully!', 'success');
        modal.style.display = 'none';
      } catch (err) {
        showToast(err?.message || 'Failed to archive Z-Report', 'error');
        btn.disabled = false;
        btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">save</span> Close Shift &amp; Archive';
      }
    });
  } catch (err) {
    content.innerHTML = `<div style="padding:24px; text-align:center; color:var(--wa-danger, #ea4335);">Failed to load shift summary: ${escapeHtml(err.message || String(err))}</div>`;
  }
}

async function loadConversation(phone, silent = false, options = {}) {
  const targetPhone = phone;
  if (!targetPhone || targetPhone !== currentPhone) return;
  const mySeq = ++loadConvoSeq;

  const [rawMsgs, rawConvos] = await Promise.all([
    aiStore.getMessages(targetPhone),
    aiStore.getConversations()
  ]);
  if (mySeq !== loadConvoSeq || currentPhone !== targetPhone || !isAiScreenActive()) {
    return;
  }
  const msgs = rawMsgs || [];
  const pKey = String(targetPhone || '').replace(/[^\d]/g, '');
  const recentList = recentWsMsgsByPhone.get(pKey);
  if (Array.isArray(recentList) && recentList.length > 0) {
    const nowMsgMs = Date.now();
    const stillPending = [];
    for (const entry of recentList) {
      if (!entry || !entry.msg || entry.expiresAt <= nowMsgMs) continue;
      if (msgs.some(m => String(m.id || '') === String(entry.msg.id || ''))) continue;
      stillPending.push(entry);
      msgs.push(entry.msg);
    }
    if (stillPending.length > 0) {
      recentWsMsgsByPhone.set(pKey, stillPending);
    } else {
      recentWsMsgsByPhone.delete(pKey);
    }
  }
  const convos = rawConvos || [];
  cachedConvos = convos;
  const convo = convos.find(c => c.phone === targetPhone);
  const openingUnreadCount = (!silent && convo) ? Math.max(0, Number(convo.unread_count || 0)) : 0;

  let unreadAnchorMsgId = '';
  if (openingUnreadCount > 0) {
    const guestMsgs = msgs
      .filter(m => !m.is_from_me && m.id)
      .sort((a, b) => (a.timestamp - b.timestamp));
    if (guestMsgs.length > 0) {
      const anchorIdx = Math.max(0, guestMsgs.length - openingUnreadCount);
      unreadAnchorMsgId = String(guestMsgs[anchorIdx].id || '');
    }
  }

  // Someone is looking at this chat, so clear unread count immediately in the
  // UI and persist the read receipt + unread reset to backend.
  const newestFromGuest = msgs
    .filter(m => !m.is_from_me)
    .sort((a, b) => (a.timestamp - b.timestamp))
    .pop();
  if (convo && Number(convo.unread_count || 0) > 0) {
    convo.unread_count = 0;
    const cachedRow = (cachedConvos || []).find(c => c.phone === targetPhone);
    if (cachedRow) cachedRow.unread_count = 0;
    const unreadSum = (cachedConvos || []).reduce((sum, c) => sum + (Number(c?.unread_count) || 0), 0);
    if (typeof window.rmsUpdateAiNavUnreadBadge === 'function') {
      window.rmsUpdateAiNavUnreadBadge(unreadSum);
    }
    const cBadge = document.getElementById('wa-chats-count-badge');
    if (cBadge) cBadge.textContent = unreadSum > 0 ? `${unreadSum} unread` : String((cachedConvos || []).length);
    if (waActiveSidebarTab === 'chats') {
      renderConversationList(cachedConvos);
    }
    aiStore.markConversationRead(phone, newestFromGuest?.id || 'clear', true);
  } else if (newestFromGuest) {
    aiStore.markConversationRead(phone, newestFromGuest.id);
  }

  const headerEl = document.getElementById('ai-conversation-header');
  const listEl = document.getElementById('ai-message-list');
  const controlsEl = document.getElementById('ai-handling-controls');
  const inputAreaEl = document.getElementById('ai-message-input-area');

  if (!headerEl || !listEl) return;

  // Measure BEFORE staging panel or input bar toggles resize #ai-message-list.
  const hadRenderedThisPhone =
    renderedChatPhone === phone &&
    listEl.dataset.renderedPhone === phone &&
    transcriptPrimed;
  const wasScrolledToBottom =
    !hadRenderedThisPhone ||
    (listEl.scrollHeight - listEl.clientHeight <= listEl.scrollTop + 40);
  const scrollBefore = listEl.scrollTop;

  if (convo) {
    const titleEl = document.getElementById('ai-convo-header-title') || headerEl.querySelector('h2');
    const identHeader = conversationIdentity(convo);
    if (titleEl) {
      if (identHeader.hasName && identHeader.number) {
        titleEl.textContent = identHeader.name + ' • ' + identHeader.number;
      } else {
        titleEl.textContent = identHeader.title;
      }
    }
    const subEl = document.getElementById('ai-convo-header-sub');
    if (subEl) {
      subEl.textContent = identHeader.number
        ? 'WhatsApp Customer'
        : (identHeader.hasName ? 'Number not shared' : 'WhatsApp Guest');
    }
    controlsEl.style.display = 'flex';
    updateHandoverBanner(convo);
    renderPinnedBanner(listEl, phone, msgs);
    renderStagingPanel(convo);
    if (convo.handling_state === 'AI_HANDLING') {
      document.getElementById('btn-takeover').style.display = 'flex';
      document.getElementById('btn-return-ai').style.display = 'none';
      inputAreaEl.style.display = 'none';
      const qTakeBtn = document.getElementById('btn-reply-takeover-now');
      if (qTakeBtn) qTakeBtn.style.display = 'inline-flex';
    } else {
      document.getElementById('btn-takeover').style.display = 'none';
      document.getElementById('btn-return-ai').style.display = 'flex';
      inputAreaEl.style.display = 'flex';
      const qTakeBtn = document.getElementById('btn-reply-takeover-now');
      if (qTakeBtn) qTakeBtn.style.display = 'none';
    }
  } else {
    if (controlsEl) controlsEl.style.display = 'none';
    if (inputAreaEl) inputAreaEl.style.display = 'none';
    updateHandoverBanner(null);
    renderPinnedBanner(listEl, phone, []);
    renderStagingPanel(null);
  }

  // Prevent background 3-second polling from wiping the DOM while an audio/video
  // element is playing, a context overlay is open, or multi-select is active.
  const isMediaPlaying = Array.from(listEl.querySelectorAll('audio, video')).some(el => !el.paused && !el.ended);
  if (silent && (isMediaPlaying || waContextOverlayOpen || waMultiSelectMode)) {
    return;
  }

  // Work out what actually arrived since the last paint.
  //
  // The first paint of a conversation is a backfill of history, not news, so
  // nothing is highlighted then — otherwise opening a chat would light up its
  // entire history.
  const incoming = [];
  const isFirstPaint = !hadRenderedThisPhone;
  if (hadRenderedThisPhone) {
    for (const m of msgs) {
      const id = String(m.id || '');
      if (!id || renderedMsgIds.has(id)) continue;
      incoming.push(id);
      highlightedMsgIds.add(id);
    }
  }
  renderedMsgIds = new Set(msgs.map(m => String(m.id || '')).filter(Boolean));
  transcriptPrimed = true;
  renderedChatPhone = phone;

  const nextSig = msgs.map(m => `${m.id || ''}:${m.timestamp || 0}:${m.text || ''}:${m.media_url || ''}:${m.reactions_json || ''}:${m.is_starred ? 1 : 0}:${m.is_pinned ? 1 : 0}:${m.is_edited ? 1 : 0}:${m.deleted_for_everyone ? 1 : 0}:${m.quoted_id || ''}`).join('\n');
  if (silent && !isFirstPaint && lastRenderedMsgsSig === nextSig) {
    return;
  }
  lastRenderedMsgsSig = nextSig;
  cachedMsgs = msgs;

  if (!wasScrolledToBottom && incoming.length > 0 && silent) {
    const incomingGuestCount = msgs.filter(m => !m.is_from_me && incoming.includes(String(m.id || ''))).length;
    pendingScrollUnreadCount += incomingGuestCount > 0 ? incomingGuestCount : incoming.length;
  } else if (wasScrolledToBottom || options.forceScrollBottom) {
    pendingScrollUnreadCount = 0;
  }

  renderMessagesDOM({
    listEl,
    phone,
    msgs,
    isFirstPaint,
    incoming,
    unreadCount: openingUnreadCount,
    unreadAnchorMsgId,
    wasScrolledToBottom,
    scrollBefore,
    silent,
    forceScrollBottom: !!options.forceScrollBottom,
    scrollToActiveHit: !!options.scrollToActiveHit,
  });
}

function renderCachedTranscript({ scrollToActiveHit = false, preserveScroll = true } = {}) {
  const listEl = document.getElementById('ai-message-list');
  if (!listEl || !currentPhone) return;
  const scrollBefore = listEl.scrollTop;
  renderMessagesDOM({
    listEl,
    phone: currentPhone,
    msgs: cachedMsgs,
    isFirstPaint: false,
    incoming: [],
    wasScrolledToBottom: !preserveScroll,
    scrollBefore,
    silent: false,
    forceScrollBottom: false,
    scrollToActiveHit,
  });
}

function renderMessagesDOM({
  listEl,
  phone,
  msgs,
  isFirstPaint = false,
  incoming = [],
  unreadCount = 0,
  unreadAnchorMsgId = '',
  wasScrolledToBottom = true,
  scrollBefore = 0,
  silent = false,
  forceScrollBottom = false,
  scrollToActiveHit = false,
}) {
  if (!listEl) return;
  listEl.dataset.renderedPhone = phone || '';

  const activeQuery = waInChatSearchOpen ? waInChatSearchQuery.trim() : '';
  if (activeQuery) {
    waInChatTotalHits = countInChatMatches(msgs, activeQuery);
    if (waInChatMatchIndex >= waInChatTotalHits) {
      waInChatMatchIndex = Math.max(0, waInChatTotalHits - 1);
    }
  } else {
    waInChatTotalHits = 0;
    waInChatMatchIndex = 0;
  }
  updateInChatSearchControls();

  if (!Array.isArray(msgs) || msgs.length === 0) {
    listEl.innerHTML = '<div style="margin:auto;text-align:center;color:var(--wa-text-2, #8696a0);font-size:13px;padding:32px 16px;">No messages in this conversation yet.</div>';
    updateScrollBottomButton(listEl);
    stopUnseenTicker();
    return;
  }

  const fmtTime = ts => {
    if (!ts) return '';
    try { return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch (_) { return ''; }
  };

  // Returns a Date truncated to local midnight (groups messages by day).
  const toMidnight = ts => {
    const d = new Date(ts * 1000);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  };

  // WhatsApp-style day label: "Today", "Yesterday", or "DD/MM/YYYY".
  const fmtDayLabel = ts => {
    if (!ts) return '';
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today - 86400000);
    const d = toMidnight(ts);
    if (d.getTime() === today.getTime()) return 'Today';
    if (d.getTime() === yesterday.getTime()) return 'Yesterday';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return dd + '/' + mm + '/' + yyyy;
  };

  // HTML for a WhatsApp-style date separator pill.
  const dateSeparatorHTML = label => (
    '<div style="display:flex;align-items:center;justify-content:center;padding:8px 0 4px;pointer-events:none;user-select:none;">' +
    '<span style="background:var(--wa-date-pill-bg, #182229);color:var(--wa-text-2, #8696a0);font-size:12px;font-weight:600;padding:4px 12px;border-radius:8px;box-shadow:var(--wa-pill-shadow, 0 1px 2px rgba(0,0,0,0.4));letter-spacing:0.3px;">' + label + '</span>' +
    '</div>'
  );

  // Build message list with WhatsApp-style date separators between days
  // and centered "N UNREAD MESSAGES" banner when opening an unread thread.
  const msgById = new Map(msgs.map(x => [String(x.id || ''), x]));
  let lastDayKey = null;
  let unreadBannerRendered = false;
  const hitCounter = { count: 0 };
  const msgParts = [];
  for (const m of msgs) {
    if (m.timestamp) {
      const dayKey = toMidnight(m.timestamp).getTime();
      if (dayKey !== lastDayKey) {
        msgParts.push(dateSeparatorHTML(fmtDayLabel(m.timestamp)));
        lastDayKey = dayKey;
      }
    }
    if (!unreadBannerRendered && unreadCount > 0 && unreadAnchorMsgId && String(m.id || '') === unreadAnchorMsgId) {
      unreadBannerRendered = true;
      msgParts.push(
        '<div class="ai-unread-divider" style="display:flex;align-items:center;justify-content:center;padding:8px 0;margin:4px 0;pointer-events:none;user-select:none;">' +
        '<span style="background:var(--wa-surface, #202c33);color:var(--wa-accent, #00a884);font-size:11px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;padding:5px 14px;border-radius:999px;box-shadow:var(--wa-pill-shadow, 0 1px 2px rgba(0,0,0,0.25));">' +
        unreadCount + ' UNREAD MESSAGE' + (unreadCount > 1 ? 'S' : '') +
        '</span>' +
        '</div>'
      );
    }
    const mine = !!m.is_from_me;
    const isDeleted = !!m.deleted_for_everyone;
    const bubbleBg = mine ? 'var(--wa-bubble-out, #005c4b)' : 'var(--wa-bubble-in, #202c33)';
    const bubbleRadius = mine ? '8px 8px 2px 8px' : '8px 8px 8px 2px';
    const timeStr = fmtTime(m.timestamp);
    const msgId = String(m.id || '').replace(/"/g, '&quot;');
    const isNew = msgId && highlightedMsgIds.has(msgId);
    const isSelected = waMultiSelectMode && msgId && waSelectedMsgIds.has(String(m.id || ''));

    let mediaPreviewHtml = '';
    if (m.media_url && !isDeleted) {
      // Relative paths (e.g. /media/receipts/...) must be prefixed with the
      // API server origin so they resolve correctly from any page origin.
      const rawUrl = m.media_url.startsWith('http') ? m.media_url : (apiOrigin() + m.media_url);
      const url = escapeHtml(rawUrl);
      const u = m.media_url.toLowerCase();
      const isAudio = u.includes('/audio_') || u.endsWith('.ogg') || u.endsWith('.opus') || u.endsWith('.mp3') || u.endsWith('.wav') || u.endsWith('.m4a') || u.endsWith('.webm') && !u.includes('/video_');
      const isVideo = u.endsWith('.mp4') || u.endsWith('.mov') || u.endsWith('.m4v') || u.endsWith('.ogv') || u.endsWith('.webm') && u.includes('/video_');
      const isDoc = u.includes('/doc_') || u.endsWith('.pdf') || u.endsWith('.doc') || u.endsWith('.docx') || u.endsWith('.txt') || u.endsWith('.csv');

      const fallbackLink = '<a href="' + url + '" target="_blank" rel="noopener" style="display:none;align-items:center;gap:6px;padding:6px 10px;background:var(--wa-media-bg, rgba(0,0,0,0.22));border-radius:8px;color:var(--wa-info, #53bdeb);font-size:12px;text-decoration:none;">' +
        '<span class="material-symbols-outlined" style="font-size:16px;">open_in_new</span> Open attachment</a>';

      if (isAudio) {
        const knownSec = getKnownVoiceDuration(rawUrl);
        const durLabel = knownSec > 0 ? formatVoiceDuration(knownSec) : '0:01';
        mediaPreviewHtml = '<div class="ai-voice-note-pill" onclick="event.stopPropagation();" style="margin-bottom:6px;display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--wa-media-bg, rgba(0,0,0,0.22));border-radius:18px;max-width:100%;min-width:0;box-sizing:border-box;">' +
          '<span class="material-symbols-outlined" style="font-size:20px;color:var(--wa-accent, #00a884);flex-shrink:0;">mic</span>' +
          '<span class="ai-voice-duration" style="font-size:11px;font-weight:700;color:var(--wa-text, #e9edef);background:rgba(0,168,132,0.22);border:none;padding:2px 7px;border-radius:99px;font-family:var(--font-mono, monospace);letter-spacing:0.02em;flex-shrink:0;">' + durLabel + '</span>' +
          '<audio class="ai-voice-audio" controls preload="metadata" style="height:32px;flex:1 1 auto;min-width:0;width:180px;max-width:100%;outline:none;" src="' + url + '" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\';"></audio>' +
          fallbackLink +
          '</div>';
      } else if (isVideo) {
        mediaPreviewHtml = '<div onclick="event.stopPropagation();" style="margin-bottom:6px;">' +
          '<video controls preload="metadata" style="max-width:100%;width:260px;max-height:220px;border-radius:6px;display:block;" src="' + url + '" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\';"></video>' +
          fallbackLink +
          '</div>';
      } else if (isDoc) {
        mediaPreviewHtml = '<a href="' + url + '" target="_blank" download style="display:flex;align-items:center;gap:10px;padding:8px 12px;background:var(--wa-media-bg, rgba(0,0,0,0.25));border-radius:8px;text-decoration:none;color:var(--wa-text, #e9edef);margin-bottom:6px;border:1px solid var(--wa-media-border, rgba(255,255,255,0.12));">' +
          '<span class="material-symbols-outlined" style="font-size:24px;color:var(--wa-red-text, #f87171);">description</span>' +
          '<div style="display:flex;flex-direction:column;overflow:hidden;">' +
          '<span style="font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Document (PDF/File)</span>' +
          '<span style="font-size:10.5px;color:var(--wa-text-2, #8696a0);">Click to view / download</span>' +
          '</div>' +
          '</a>';
      } else {
        mediaPreviewHtml = '<div style="margin-bottom:6px;cursor:pointer;" onclick="openReceiptLightbox(\'' + url + '\')">' +
          '<img src="' + url + '" alt="Media" style="max-width:100%;width:240px;max-height:240px;border-radius:6px;display:block;border:1px solid var(--wa-media-border, rgba(255,255,255,0.15));object-fit:cover;" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\';" />' +
          fallbackLink +
          '</div>';
      }
    }

    let quoteCardHtml = '';
    if (!isDeleted && (m.quoted_id || m.quoted_text)) {
      const qTarget = m.quoted_id ? msgById.get(String(m.quoted_id)) : null;
      const qSenderLabel = m.quoted_sender || (qTarget?.is_from_me ? 'You' : 'Customer');
      const qSnippet = (m.quoted_text || qTarget?.text || '[Message]').trim();
      quoteCardHtml =
        '<div class="ai-bubble-quote" data-quote-target="' + escapeHtml(String(m.quoted_id || '')) + '"' +
        ' style="margin-bottom:6px;padding:6px 9px;background:rgba(0,0,0,0.22);border-left:3.5px solid var(--wa-accent, #00a884);border-radius:6px;cursor:pointer;display:flex;flex-direction:column;gap:2px;max-width:100%;">' +
        '<span style="font-size:11px;font-weight:800;color:var(--wa-accent, #00a884);">' + escapeHtml(qSenderLabel) + '</span>' +
        '<span style="font-size:11.5px;color:var(--wa-text-2, #cfd8dc);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(qSnippet) + '</span>' +
        '</div>';
    }

    const rawText = String(m.text || '').trim();
    const isTagOnly = isTagOnlyMessageText(rawText, !!m.media_url);
    let textHtml = '';
    if (isDeleted) {
      textHtml = '<span style="font-style:italic;opacity:0.78;display:inline-flex;align-items:center;gap:5px;"><span class="material-symbols-outlined" style="font-size:15px;">block</span> ' + escapeHtml(rawText || 'This message was deleted') + '</span>';
    } else if (m.media_url) {
      if (!isTagOnly && rawText !== '') {
        textHtml = '<span>' + buildHighlightedMessageHtml(rawText, activeQuery, waInChatMatchIndex, hitCounter) + '</span>';
      }
    } else {
      textHtml = '<span>' + buildHighlightedMessageHtml(rawText, activeQuery, waInChatMatchIndex, hitCounter) + '</span>';
    }

    // Reactions pill bar
    let reactionsHtml = '';
    if (m.reactions_json && !isDeleted) {
      try {
        const rMap = JSON.parse(m.reactions_json);
        if (rMap && typeof rMap === 'object') {
          const counts = new Map();
          const mineEmojis = new Set();
          Object.entries(rMap).forEach(([reactor, em]) => {
            if (!em) return;
            counts.set(em, (counts.get(em) || 0) + 1);
            if (reactor === 'me') mineEmojis.add(em);
          });
          if (counts.size > 0) {
            const pills = Array.from(counts.entries()).map(([em, cnt]) => {
              const isMineReact = mineEmojis.has(em);
              return '<button type="button" class="ai-reaction-pill' + (isMineReact ? ' ai-reaction-pill--mine' : '') + '" data-msg-id="' + msgId + '" data-emoji="' + escapeHtml(em) + '" title="Tap to toggle reaction">' +
                '<span>' + escapeHtml(em) + '</span>' + (cnt > 1 ? '<span style="font-size:10.5px;margin-left:2px;">' + cnt + '</span>' : '') +
                '</button>';
            }).join('');
            reactionsHtml = '<div class="ai-msg-reactions" style="display:flex;gap:4px;flex-wrap:wrap;margin-top:-4px;margin-bottom:2px;align-self:' + (mine ? 'flex-end' : 'flex-start') + ';z-index:2;">' + pills + '</div>';
          }
        }
      } catch (_) { }
    }

    const starBadge = m.is_starred && !isDeleted ? '<span class="material-symbols-outlined" style="font-size:12px;color:#FFB703;" title="Starred">star</span>' : '';
    const pinBadge = m.is_pinned && !isDeleted ? '<span class="material-symbols-outlined" style="font-size:12px;color:var(--wa-accent, #00a884);" title="Pinned">push_pin</span>' : '';
    const editedBadge = m.is_edited && !isDeleted ? '<span style="font-size:10px;opacity:0.75;margin-right:2px;">Edited</span>' : '';

    const selectCheckbox = waMultiSelectMode
      ? '<label class="ai-msg-select-box" style="display:flex;align-items:center;padding:4px 8px 4px 0;cursor:pointer;flex-shrink:0;"><input type="checkbox" class="ai-msg-select-chk" data-msg-id="' + msgId + '" ' + (isSelected ? 'checked' : '') + ' style="width:18px;height:18px;accent-color:var(--wa-accent, #00a884);cursor:pointer;" /></label>'
      : '';

    msgParts.push(
      '<div class="ai-msg-row" style="display:flex;align-items:center;justify-content:' + (mine ? 'flex-end' : 'flex-start') + ';width:100%;">' +
      (!mine ? selectCheckbox : '') +
      '<div class="ai-msg-wrap' + (isNew ? ' ai-msg-wrap--unseen' : '') + '" data-msg-id="' + msgId + '"' +
      ' style="align-self:' + (mine ? 'flex-end' : 'flex-start') + ';max-width:72%;min-width:0;display:flex;flex-direction:column;position:relative;touch-action:pan-y pinch-zoom;">' +
      '<span class="ai-swipe-reply-hint" aria-hidden="true"><span class="material-symbols-outlined" style="font-size:18px;">reply</span></span>' +
      '<div class="ai-bubble"' +
      ' style="position:relative;max-width:100%;box-sizing:border-box;overflow:hidden;padding:6px 26px 6px 12px;background:' + bubbleBg + ';color:var(--wa-text, #e9edef);border-radius:' + bubbleRadius + ';box-shadow:var(--wa-bubble-shadow, 0 1px 1px rgba(0,0,0,0.25));white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.35;display:inline-block;cursor:pointer;transition:transform 0.14s ease;">' +
      (msgId ? '<button type="button" class="ai-msg-menu-trigger" data-msg-id="' + msgId + '" title="Message options" aria-label="Message options"><span class="material-symbols-outlined" style="font-size:17px;">keyboard_arrow_down</span></button>' : '') +
      quoteCardHtml +
      mediaPreviewHtml +
      textHtml +
      '<span style="font-size:10.5px;color:' + (mine ? 'var(--wa-bubble-out-meta, rgba(233,237,239,0.65))' : 'var(--wa-text-2, #8696a0)') + ';margin-left:8px;display:inline-flex;align-items:center;gap:3px;float:right;margin-top:4px;">' +
      pinBadge + starBadge + editedBadge + timeStr +
      (mine && !isDeleted ? '<span class="material-symbols-outlined" style="font-size:14px;color:var(--wa-info, #53bdeb);">done_all</span>' : '') +
      '</span>' +
      '</div>' +
      reactionsHtml +
      '</div>' +
      (mine ? selectCheckbox : '') +
      '</div>'
    );
  }
  listEl.innerHTML = msgParts.join('');
  hydrateVoiceNotes(listEl);

  // Jump & highlight when clicking a quoted snippet card inside any bubble
  listEl.querySelectorAll('.ai-bubble-quote').forEach(qCard => {
    qCard.addEventListener('click', (e) => {
      e.stopPropagation();
      const targetId = qCard.dataset.quoteTarget;
      if (targetId) scrollToAndHighlightMessage(listEl, targetId);
    });
  });

  // Reaction pill toggle on direct tap
  listEl.querySelectorAll('.ai-reaction-pill').forEach(pill => {
    pill.addEventListener('click', async (e) => {
      e.stopPropagation();
      const mid = pill.dataset.msgId;
      const emoji = pill.dataset.emoji;
      if (!mid || !emoji) return;
      try {
        await aiStore.reactMessage(phone, mid, emoji);
        loadConversation(phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to update reaction', 'error');
      }
    });
  });

  // Multi-select checkboxes
  listEl.querySelectorAll('.ai-msg-select-chk').forEach(chk => {
    chk.addEventListener('change', () => {
      const mid = chk.dataset.msgId;
      if (!mid) return;
      if (chk.checked) waSelectedMsgIds.add(mid);
      else waSelectedMsgIds.delete(mid);
      updateMultiSelectCounter();
    });
  });

  // Interactive bubble bindings: chevron button, right-click, swipe-right to reply, long-press menu
  let suppressNextBubbleClick = false;
  listEl.querySelectorAll('.ai-msg-wrap').forEach(wrap => {
    const mid = wrap.dataset.msgId;
    const m = msgById.get(String(mid || ''));
    const bubble = wrap.querySelector('.ai-bubble');
    const hint = wrap.querySelector('.ai-swipe-reply-hint');
    const menuBtn = wrap.querySelector('.ai-msg-menu-trigger');
    if (!m || !bubble) return;

    if (menuBtn) {
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openMessageContextMenu(phone, m, bubble, menuBtn.getBoundingClientRect());
      });
    }

    bubble.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openMessageContextMenu(phone, m, bubble, bubble.getBoundingClientRect());
    });

    bubble.addEventListener('click', (e) => {
      if (suppressNextBubbleClick) {
        suppressNextBubbleClick = false;
        return;
      }
      if (e.target && e.target.closest && e.target.closest('audio, video, a, button, .ai-voice-note-pill, .ai-bubble-quote')) {
        return;
      }
      if (waMultiSelectMode) {
        const chk = wrap.closest('.ai-msg-row')?.querySelector('.ai-msg-select-chk');
        if (chk) {
          chk.checked = !chk.checked;
          if (chk.checked) waSelectedMsgIds.add(String(m.id));
          else waSelectedMsgIds.delete(String(m.id));
          updateMultiSelectCounter();
        }
        return;
      }
      acknowledgeMessage(mid, wrap);
    });

    // Touch / pointer: long-press (hold 420ms) + swipe right to reply/tag
    let startX = 0;
    let startY = 0;
    let pointerActive = false;
    let swiping = false;
    let longPressTimer = null;

    const clearLongPress = () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };

    const onStart = (cx, cy, target, isTouchEvent) => {
      if (target && target.closest && target.closest('audio, video, a, button, input, .ai-voice-note-pill')) return;
      startX = cx;
      startY = cy;
      pointerActive = true;
      swiping = false;
      clearLongPress();
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (!pointerActive || swiping) return;
        suppressNextBubbleClick = true;
        if (typeof navigator.vibrate === 'function') {
          try { navigator.vibrate(20); } catch (_) { }
        }
        openMessageContextMenu(phone, m, bubble, bubble.getBoundingClientRect());
      }, isTouchEvent ? 400 : 520);
    };

    const onMove = (cx, cy, ev) => {
      if (!pointerActive) return;
      const dx = cx - startX;
      const dy = cy - startY;
      if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
        clearLongPress();
      }
      // Swipe right gesture for replying/tagging
      if (dx > 12 && Math.abs(dx) > Math.abs(dy) * 1.35) {
        swiping = true;
        if (ev && ev.cancelable) ev.preventDefault();
        const clamped = Math.min(dx, 62);
        bubble.style.transition = 'none';
        bubble.style.transform = `translateX(${clamped}px)`;
        if (hint) {
          hint.style.opacity = String(Math.min(1, clamped / 44));
          hint.style.transform = `translateY(-50%) scale(${0.75 + 0.25 * Math.min(1, clamped / 44)})`;
        }
      }
    };

    const onEnd = (cx) => {
      clearLongPress();
      if (!pointerActive) return;
      pointerActive = false;
      const dx = (cx || startX) - startX;
      bubble.style.transition = 'transform 0.16s ease';
      bubble.style.transform = '';
      if (hint) {
        hint.style.opacity = '0';
        hint.style.transform = 'translateY(-50%) scale(0.75)';
      }
      if (swiping && dx >= 44 && !m.deleted_for_everyone) {
        suppressNextBubbleClick = true;
        if (typeof navigator.vibrate === 'function') {
          try { navigator.vibrate(15); } catch (_) { }
        }
        setReplyPreview(m);
      }
      swiping = false;
    };

    const cancelSwipeGesture = () => {
      clearLongPress();
      pointerActive = false;
      swiping = false;
      bubble.style.transition = 'transform 0.14s ease';
      bubble.style.transform = '';
      if (hint) {
        hint.style.opacity = '0';
        hint.style.transform = 'translateY(-50%) scale(0.75)';
      }
    };

    wrap.addEventListener('touchstart', (e) => {
      if (e.touches && e.touches.length > 1) {
        cancelSwipeGesture();
        return;
      }
      if (e.touches && e.touches[0]) {
        onStart(e.touches[0].clientX, e.touches[0].clientY, e.target, true);
      }
    }, { passive: true });
    wrap.addEventListener('touchmove', (e) => {
      if (e.touches && e.touches.length > 1) {
        cancelSwipeGesture();
        return;
      }
      if (e.touches && e.touches[0]) {
        onMove(e.touches[0].clientX, e.touches[0].clientY, e);
      }
    }, { passive: false });
    wrap.addEventListener('touchend', (e) => {
      if (e.touches && e.touches.length > 0) {
        cancelSwipeGesture();
        return;
      }
      const cx = e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientX : startX;
      onEnd(cx);
    }, { passive: true });
    wrap.addEventListener('touchcancel', () => cancelSwipeGesture(), { passive: true });
  });

  // Scroll handling:
  //  - If stepping/typing an in-chat search query, center on the active highlight.
  //  - If opening/returning to the chat, receiving new messages, or already pinned
  //    at bottom, anchor cleanly to the lowest / newest message (including across
  //    late image/layout settling).
  //  - Otherwise restore the operator's exact reading offset.
  if (scrollToActiveHit && activeQuery) {
    stopScrollPin();
    requestAnimationFrame(() => {
      const activeHit = document.getElementById('ai-chat-active-hit');
      if (activeHit) {
        activeHit.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      updateScrollBottomButton(listEl);
      startUnseenTicker(listEl);
    });
  } else if (forceScrollBottom || isFirstPaint || (incoming.length > 0 && !activeQuery) || (wasScrolledToBottom && !silent && !activeQuery)) {
    scrollChatToBottom(listEl, { trackLateLoads: true });
    requestAnimationFrame(() => startUnseenTicker(listEl));
  } else {
    stopScrollPin();
    listEl.scrollTop = scrollBefore;
    updateScrollBottomButton(listEl);
    startUnseenTicker(listEl);
  }
}


// --- In-Chat Staging & Verification Modals ---
let pendingExtraCharges = [];
let pendingOrderItems = [];
let isEditingCharges = false;
let activeStagedPhone = null;
let activeStagedOrderId = null;
let activeStagedItemsSig = null;
let deliveryPresetAutoAppliedKey = null;
let isEditingDeliveryAddress = false;
let activeDeliveryAddressOrder = null;
let pendingAutoOpenOrderModal = null;

function getStagingOrderKey(convo) {
  if (!convo || !convo.phone) return '';
  const oid = (convo.staged_order && convo.staged_order.order_id) || convo.staged_order_id || '';
  return oid ? `${convo.phone}:${oid}` : '';
}

function isStagingPanelOpened(convo) {
  const key = getStagingOrderKey(convo);
  return !!key && userOpenedStagingKeys.has(key);
}

function setStagingPanelOpened(convo, open) {
  const key = getStagingOrderKey(convo);
  if (!key) return;
  if (open) {
    if (!currentPhone || convo.phone !== currentPhone) return;
    userOpenedStagingKeys.clear();
    userOpenedStagingKeys.add(key);
  } else {
    userOpenedStagingKeys.delete(key);
  }
}

function getStagingCustomerBadge(convo, orderId = '') {
  const ident = convo ? conversationIdentity(convo) : null;
  const label = ident ? (ident.hasName && ident.number ? `${ident.name} (${ident.number})` : ident.title) : (convo?.phone || '');
  const oid = orderId ? ` • #${escapeHtml(String(orderId))}` : '';
  return `<span class="ai-staging-customer-pill" style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(0,168,132,0.16);color:var(--wa-accent, #00a884);font-weight:700;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(label)}${oid}</span>`;
}

function clearStagingPanel(panel) {
  if (panel) {
    panel.style.display = 'none';
    panel.innerHTML = '';
    panel.dataset.view = '';
    panel.dataset.phone = '';
    panel.dataset.orderId = '';
    panel.dataset.collapsedSig = '';
  }
  isEditingCharges = false;
  isEditingDeliveryAddress = false;
  activeStagedPhone = null;
  activeStagedOrderId = null;
  activeStagedItemsSig = null;
}

function renderCollapsedStagingBar(panel, convo, deliveryConfirmed) {
  if (!panel || !convo || !currentPhone || convo.phone !== currentPhone) {
    clearStagingPanel(panel);
    return;
  }
  const staged = convo.staged_order || {};
  const total = Number(staged.total || 0);
  const orderId = staged.order_id || convo.staged_order_id || '';
  const stage = String(convo.order_stage || '').toUpperCase();
  const delivery = isDeliveryStaged(staged);
  const typeLabel = delivery
    ? 'Delivery'
    : (String(staged.order_type || '').toUpperCase() === 'WALK_IN' ? 'Pickup' : (sanitizeOrderDeliveryLabel(staged.table_label || 'Dine-in', convo) || 'Dine-in'));

  let meta;
  if (deliveryConfirmed) {
    const st = String(staged.status || 'PENDING').toUpperCase();
    const label = st === 'FULFILLED' ? 'Delivered' : (st === 'PROCESSING' ? 'Preparing' : 'Ready for dispatch');
    meta = { icon: 'delivery_dining', color: 'var(--wa-accent, #00a884)', bg: 'rgba(0,168,132,0.11)', title: `Paid · ${label}`, btn: st === 'FULFILLED' ? 'View Order' : 'Dispatch / Rider' };
  } else if (stage === 'PAYMENT_SUBMITTED') {
    meta = { icon: 'verified', color: 'var(--wa-accent, #00a884)', bg: 'rgba(0,168,132,0.14)', title: 'Receipt Uploaded', btn: 'Verify Receipt' };
  } else if (stage === 'AWAITING_PAYMENT') {
    meta = { icon: 'hourglass_top', color: 'var(--wa-info, #53bdeb)', bg: 'rgba(83,189,235,0.11)', title: 'Bill Sent · Awaiting Transfer', btn: 'Payment & Bill' };
  } else {
    meta = { icon: 'receipt_long', color: 'var(--wa-amber, #F59E0B)', bg: 'rgba(245,158,11,0.12)', title: 'Ready to Review & Send Bill', btn: 'Review & Send Bill' };
  }

  panel.dataset.view = 'collapsed';
  panel.innerHTML = `
    <div id="ai-chat-collapsed-bar" data-phone="${escapeHtml(convo.phone)}" data-order-id="${escapeHtml(orderId)}" style="padding:10px 16px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;background:${meta.bg};cursor:pointer;transition:filter 0.15s;">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;">
        <div style="width:32px;height:32px;border-radius:10px;background:var(--wa-surface, #202c33);color:${meta.color};display:flex;align-items:center;justify-content:center;flex-shrink:0;">
          <span class="material-symbols-outlined" style="font-size:19px;">${meta.icon}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap;">
          <strong style="font-size:13px;color:var(--wa-text, #e9edef);">#${escapeHtml(orderId || 'ORDER')}</strong>
          <span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:var(--wa-surface, #202c33);color:var(--wa-text-2, #8696a0);">${escapeHtml(typeLabel)}</span>
          <span style="font-size:12.5px;color:var(--wa-text, #e9edef);font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(meta.title)}</span>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-shrink:0;">
        <strong style="font-size:14px;color:${meta.color};font-variant-numeric:tabular-nums;">${formatCurrency(total)}</strong>
        <button type="button" id="btn-open-staging-panel" style="background:${meta.color};border:none;color:var(--wa-on-accent, #111b21);font-size:12px;font-weight:800;padding:7px 14px;border-radius:9px;display:inline-flex;align-items:center;gap:5px;cursor:pointer;white-space:nowrap;box-shadow:0 2px 8px rgba(0,0,0,0.18);">
          <span>${escapeHtml(meta.btn)}</span>
          <span class="material-symbols-outlined" style="font-size:16px;">open_in_new</span>
        </button>
      </div>
    </div>
  `;

  const openTrigger = panel.querySelector('#ai-chat-collapsed-bar');
  if (openTrigger) {
    openTrigger.addEventListener('click', () => {
      if (!currentPhone || currentPhone !== convo.phone || panel.dataset.phone !== convo.phone) return;
      openOrderWorkflowModal(convo);
    });
  }
}

function isDeliveryStaged(staged) {
  if (!staged) return false;
  return String(staged.order_type || '').toUpperCase() === 'DELIVERY' ||
    String(staged.table_label || '').toLowerCase().startsWith('delivery:');
}

function isPickupStaged(staged) {
  if (!staged || isDeliveryStaged(staged)) return false;
  const oType = String(staged.order_type || '').toUpperCase();
  const label = String(staged.table_label || staged.table || '').toLowerCase();
  const notes = String(staged.server_notes || '').toLowerCase();
  return oType === 'WALK_IN' || /pick[\s-]?up/.test(label) || notes.includes('pickup');
}

function sanitizeOrderDeliveryLabel(rawLabel, convo = null) {
  const raw = String(rawLabel || '').trim();
  if (!raw) return '';
  const c = convo || currentConvo || {};
  const ident = conversationIdentity(c);
  const realDigits = String(ident.number || '').replace(/\D/g, '');
  const convoRawPhone = String(c.phone || '').replace(/^\+/, '').trim();
  const rawIsLid = convoRawPhone && (
    convoRawPhone.length > 13 ||
    isNaN(convoRawPhone) ||
    (realDigits && realDigits !== convoRawPhone) ||
    (!ident.number && String(c.jid || '').toLowerCase().endsWith('@lid'))
  );

  let stripped = false;
  let out = raw.replace(/\(\s*([+\d][\d\s-]{5,20}\d)\s*\)/g, (full, inner) => {
    const digits = inner.replace(/\D/g, '');
    if (!digits) return full;
    if (realDigits && digits === realDigits) return full;
    const isLidMatch = (rawIsLid && digits === convoRawPhone) || digits.length > 13;
    if (!isLidMatch) return full;
    if (ident.number) return `(${ident.number})`;
    stripped = true;
    return '';
  });

  if (stripped) {
    out = out
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/Delivery:\s*-\s*/i, 'Delivery: ')
      .replace(/Delivery Address:\s*-\s*/i, 'Delivery Address: ')
      .replace(/^\s*-\s*/, '')
      .trim();
  }
  return out;
}

function deliveryAddressForStaged(staged, convo = null) {
  if (!staged) return '';
  const label = sanitizeOrderDeliveryLabel(staged.table_label || staged.table || '', convo);
  if (label.toLowerCase().startsWith('delivery:')) {
    return label.slice('delivery:'.length).trim();
  }
  return label.trim();
}

function extraChargeValue(ch, subtotal) {
  const type = String(ch?.type || 'fixed').toLowerCase();
  const amount = Number(ch?.amount || 0);
  if (type === 'percent' || type === 'percentage') {
    return Math.round(subtotal * amount) / 100;
  }
  return Math.round(amount * 100) / 100;
}

function extraChargeLabel(ch) {
  const type = String(ch?.type || 'fixed').toLowerCase();
  if (type === 'percent' || type === 'percentage') {
    return `${ch.name} (${Number(ch.amount || 0)}%)`;
  }
  return ch.name;
}

function splitDeliveryAddress(address) {
  let raw = String(address || '').trim();
  let customerName = '';
  let customerPhone = '';

  const dashIdx = raw.indexOf(' - ');
  if (dashIdx > 0) {
    const head = raw.slice(0, dashIdx).trim();
    const rest = raw.slice(dashIdx + 3).trim();
    const digitsInHead = (head.match(/\d/g) || []).length;
    if (digitsInHead >= 7 || /^name\s*:/i.test(head)) {
      const phoneMatch = head.match(/\(([^)]*\d{7,}[^)]*)\)/);
      if (phoneMatch) {
        customerPhone = phoneMatch[1].trim();
        customerName = head.replace(phoneMatch[0], '').replace(/^name\s*:\s*/i, '').replace(/[,;|\-\s]+$/, '').trim();
      } else {
        customerName = head.replace(/^name\s*:\s*/i, '').trim();
      }
      raw = rest;
    }
  }

  const match = raw.match(/^(.*?)(?:,?\s*Landmark:\s*(.*))$/i);
  if (match) {
    return {
      customerName,
      customerPhone,
      base: match[1].replace(/[,\s]+$/, ''),
      landmark: match[2].trim()
    };
  }
  return { customerName, customerPhone, base: raw, landmark: '' };
}

function renderDeliveryAddressSection(staged, delivery, convo = null) {
  if (!delivery) return '';
  const address = deliveryAddressForStaged(staged, convo);
  if (isEditingDeliveryAddress) {
    const parts = splitDeliveryAddress(address);
    const ident = conversationIdentity(convo || currentConvo || {});
    const prefillPhone = parts.customerPhone || ident.number || '';
    return `
      <div style="display:flex;flex-direction:column;gap:6px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:8px;padding:10px 12px;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div style="display:flex;flex-direction:column;gap:4px;">
            <div style="font-size:11.5px;color:var(--wa-text-2, #8696a0);font-weight:600;">Customer name</div>
            <input id="ai-delivery-name-input" type="text" value="${escapeHtml(parts.customerName || ident.name || '')}" placeholder="e.g. Chinedu Okafor" style="height:32px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 10px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
          </div>
          <div style="display:flex;flex-direction:column;gap:4px;">
        <div style="font-size:11.5px;color:var(--wa-text-2, #8696a0);font-weight:600;">Active call line (or WhatsApp)</div>
        <input id="ai-delivery-phone-input" type="text" value="${escapeHtml(parts.customerPhone || prefillPhone)}" placeholder="e.g. 08031234567 or WhatsApp" style="height:32px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 10px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
      </div>
    </div>
    <div style="font-size:11.5px;color:var(--wa-text-2, #8696a0);font-weight:600;">Delivery address (number &amp; street name)</div>
    <input id="ai-delivery-address-input" type="text" value="${escapeHtml(parts.base)}" placeholder="e.g. 12B Admiralty Way" style="height:32px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 10px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
    <div style="font-size:11.5px;color:var(--wa-text-2, #8696a0);font-weight:600;">Nearest landmark / note (optional)</div>
    <input id="ai-delivery-landmark-input" type="text" value="${escapeHtml(parts.landmark)}" placeholder="Optional (e.g. Beside GTBank)" style="height:32px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 10px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" id="ai-cancel-delivery-address" style="height:30px;padding:0 10px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;color:var(--wa-text-2, #8696a0);font-size:11.5px;font-weight:600;cursor:pointer;">Cancel</button>
          <button type="button" id="ai-save-delivery-address" style="height:30px;padding:0 12px;background:var(--wa-accent, #00a884);border:none;border-radius:6px;color:var(--wa-on-accent, #111b21);font-size:11.5px;font-weight:700;cursor:pointer;">Save Details</button>
        </div>
      </div>
    `;
  }
  return `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:8px;padding:9px 12px;">
      <div style="display:flex;flex-direction:column;gap:2px;min-width:0;">
        <span style="font-size:11px;color:var(--wa-text-2, #8696a0);font-weight:600;">📍 Delivery details</span>
        <span style="font-size:12px;color:var(--wa-text, #e9edef);line-height:1.35;">${escapeHtml(address || 'Not provided')}</span>
      </div>
      <button type="button" id="ai-edit-delivery-address" style="flex-shrink:0;height:28px;padding:0 9px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;color:var(--wa-info, #53bdeb);font-size:11px;font-weight:700;cursor:pointer;">Edit</button>
    </div>
  `;
}

function bindDeliveryAddressEditor(panel, convo, staged) {
  const targetPhone = convo?.phone || '';
  const editBtn = panel.querySelector('#ai-edit-delivery-address');
  if (editBtn) {
    editBtn.addEventListener('click', () => {
      if (!targetPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone) return;
      isEditingDeliveryAddress = true;
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const cancelBtn = panel.querySelector('#ai-cancel-delivery-address');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      if (!targetPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone) return;
      isEditingDeliveryAddress = false;
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const saveBtn = panel.querySelector('#ai-save-delivery-address');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      if (!targetPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone || saveBtn.disabled) return;
      const nameEl = panel.querySelector('#ai-delivery-name-input');
      const phoneEl = panel.querySelector('#ai-delivery-phone-input');
      const addressEl = panel.querySelector('#ai-delivery-address-input');
      const landmarkEl = panel.querySelector('#ai-delivery-landmark-input');
      const customerName = (nameEl?.value || '').trim();
      const customerPhone = (phoneEl?.value || '').trim();
      const address = (addressEl?.value || '').trim();
      const landmark = (landmarkEl?.value || '').trim();
      const addressWords = address.split(/\s+/).filter(Boolean).length;
      const hasNumberAndStreet = /\d/.test(address) && addressWords >= 2;
      if (addressWords < 3 && !hasNumberAndStreet) {
        showToast('Enter delivery address (number and street name).', 'warning');
        return;
      }

      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving...';
      let saved = false;
      try {
        const res = await aiStore.updateDeliveryAddress(targetPhone, address, landmark, false, customerName, customerPhone);
        saved = true;
        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          isEditingDeliveryAddress = false;
          panel.dataset.view = '';
          const liveConvo = (Array.isArray(cachedConvos) ? cachedConvos.find(c => c.phone === targetPhone) : null) || convo;
          if (liveConvo && liveConvo.staged_order) {
            if (res?.table_label) {
              liveConvo.staged_order.table_label = res.table_label;
            }
            if (res?.delivery_address) {
              liveConvo.staged_order.delivery_address = res.delivery_address;
              liveConvo.staged_order.server_notes = `Delivery Address: ${res.delivery_address}`;
            }
          }
          renderStagingPanel(liveConvo);
        }
        showToast('Delivery details updated.', 'success');
        if (currentPhone === targetPhone) {
          await loadConversation(targetPhone);
        }
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to update delivery details', 'error');
      } finally {
        if (!saved && saveBtn.isConnected && currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save Details';
        }
      }
    });
  }
}

function formatShortPhoneForBill(raw) {
  const s = String(raw || '').trim();
  if (!s || /^whatsapp$/i.test(s)) return s;
  const digits = s.replace(/\D/g, '');
  if (s.startsWith('+') && digits.length >= 7) return '+' + digits;
  if (digits.startsWith('234') && digits.length === 13) return '+' + digits;
  return digits.length >= 7 ? digits : s;
}

function shortBillChargeLabel(ch) {
  const type = String(ch?.type || 'fixed').toLowerCase();
  if (type === 'percent' || type === 'percentage') {
    return `${ch.name} (${Number(ch.amount || 0)}%)`;
  }
  const trimmed = String(ch?.name || '').trim();
  const low = trimmed.toLowerCase();
  if (low === 'delivery fee') return 'Delivery';
  if (low === 'takeaway pack' || low === 'take-away pack' || low === 'takeout pack') return 'Pack';
  return trimmed;
}

function formatShortDeliveryBillLocation(rawAddr, fallbackPhone) {
  const parts = splitDeliveryAddress(rawAddr);
  let street = String(parts.base || rawAddr || '').trim();
  if (parts.landmark && !street.toLowerCase().includes(parts.landmark.toLowerCase())) {
    street = street ? `${street}, ${parts.landmark}` : parts.landmark;
  }
  let phone = formatShortPhoneForBill(parts.customerPhone || '');
  if (!phone || /^whatsapp$/i.test(phone)) {
    const fb = formatShortPhoneForBill(fallbackPhone || '');
    if (fb) phone = fb;
  }
  if (phone && !/^whatsapp$/i.test(phone)) {
    return `📍 ${street} | ${phone}`;
  }
  if (parts.customerName && /^whatsapp$/i.test(phone)) {
    return `📍 ${street} | ${parts.customerName} (WhatsApp)`;
  }
  if (parts.customerName) {
    return `📍 ${street} | ${parts.customerName}`;
  }
  return `📍 ${street || 'To be confirmed'}`;
}

function buildLocalBillText(convo, charges = [], customItems = null) {
  const staged = convo.staged_order || {};
  const items = (customItems && customItems.length > 0) ? customItems : (staged.items || []);
  const subtotal = items.reduce((s, it) => s + (Number(it.unit_price || it.price || 0) * (Number(it.quantity) || 1)), 0);
  const taxRate = (Number(staged.subtotal) > 0 && Number(staged.tax) > 0)
    ? (Number(staged.tax) / Number(staged.subtotal))
    : 0;
  const tax = taxRate > 0 ? (Math.round(subtotal * taxRate * 100) / 100) : 0;
  const extraTotal = charges.reduce((s, c) => s + extraChargeValue(c, subtotal), 0);
  const total = subtotal + tax + extraTotal;
  const delivery = isDeliveryStaged(staged);
  const pickup = isPickupStaged(staged);
  const address = deliveryAddressForStaged(staged, convo);
  const ident = conversationIdentity(convo || {});
  const venueAddr = String((settingsStore?.getAll?.() || {})?.address || (settingsStore?.getAll?.() || {})?.global?.address || '').trim();

  let text = `*UJ KITCHEN AND BAR - ORDER BILL*\n\n`;
  if (delivery) {
    text += `${formatShortDeliveryBillLocation(address, ident.number || '')}\n\n`;
  } else if (pickup) {
    text += venueAddr
      ? `🛍️ Pickup (In-Restaurant) — ${venueAddr}\n\n`
      : `🛍️ Pickup (In-Restaurant)\n\n`;
  } else {
    const lbl = sanitizeOrderDeliveryLabel(staged.table_label || staged.table || staged.order_type || 'On-site', convo);
    text += `🍽️ ${lbl || `Order #${staged.order_id || ''}`}\n\n`;
  }
  items.forEach(it => {
    const price = Number(it.unit_price || it.price || 0);
    const qty = Number(it.quantity || 1);
    text += `- ${qty}x ${it.name} - ${formatCurrency(price * qty)}\n`;
  });
  text += `\nSubtotal: ${formatCurrency(subtotal)}\n`;
  if (tax > 0) {
    text += `Tax (${Math.round(taxRate * 100)}%): ${formatCurrency(tax)}\n`;
  }
  charges.forEach(ch => {
    text += `${shortBillChargeLabel(ch)}: ${formatCurrency(extraChargeValue(ch, subtotal))}\n`;
  });
  text += `.................................\n`;
  text += `*TOTAL: ${formatCurrency(total)}*\n`;
  text += `.................................\n`;
  const { bankName, accountName, accountNumber } = resolveEffectiveWhatsAppBank();
  if (accountNumber) {
    const payParts = [];
    if (bankName) payParts.push(bankName);
    if (accountName) payParts.push(accountName);
    payParts.push(`*${accountNumber}*`);
    text += `*Pay:* ${payParts.join(' - ')}\n\n`;
  } else {
    text += `\n`;
  }
  if (delivery) {
    text += `📸 *Reply with your receipt screenshot of ${formatCurrency(total)} here.* No cash on delivery.`;
  } else if (pickup) {
    text += `📸 *Reply with your receipt screenshot of ${formatCurrency(total)} here.* Full payment required before prep.`;
  } else {
    text += `📸 *Reply with your receipt screenshot of ${formatCurrency(total)} here.*`;
  }
  return text;
}

function renderStagingPanel(convo) {
  const panel = document.getElementById('ai-chat-staging-panel');
  if (!panel) return;

  if (!convo || !currentPhone || convo.phone !== currentPhone) {
    clearStagingPanel(panel);
    return;
  }

  const staged = convo?.staged_order || {};
  const stagedStatus = String(staged.status || '').toUpperCase();
  const isOrderCancelled = stagedStatus === 'CANCELLED' || String(convo?.order_stage || '').toUpperCase() === 'CANCELLED';
  const deliveryConfirmed = !!convo &&
    convo.order_stage === 'CONFIRMED' &&
    String(staged.order_type || '').toUpperCase() === 'DELIVERY' &&
    stagedStatus !== 'FULFILLED' &&
    stagedStatus !== 'CANCELLED';

  if (!convo || !convo.order_stage || !convo.staged_order_id || isOrderCancelled ||
    (convo.order_stage === 'CONFIRMED' && !deliveryConfirmed)) {
    clearStagingPanel(panel);
    return;
  }

  const incomingItemsSig = JSON.stringify((staged.items || []).map(it => `${it.item_id || it.id || it.name}:${it.quantity}:${it.unit_price || it.price || 0}`));

  // If switched to a different customer chat or a new staged order on the same chat, reset editing state
  if (
    activeStagedPhone !== convo.phone ||
    activeStagedOrderId !== convo.staged_order_id ||
    panel.dataset.phone !== convo.phone ||
    panel.dataset.orderId !== (convo.staged_order_id || '')
  ) {
    activeStagedPhone = convo.phone;
    activeStagedOrderId = convo.staged_order_id;
    activeStagedItemsSig = incomingItemsSig;
    isEditingCharges = false;
    pendingExtraCharges = [];
    pendingOrderItems = [];
    isEditingDeliveryAddress = false;
    activeDeliveryAddressOrder = null;
    panel.dataset.view = '';
    panel.dataset.collapsedSig = '';
  } else if (activeStagedItemsSig !== incomingItemsSig && !isEditingCharges) {
    activeStagedItemsSig = incomingItemsSig;
    pendingOrderItems = [];
    panel.dataset.view = '';
  }

  panel.dataset.phone = convo.phone;
  panel.dataset.orderId = convo.staged_order_id || '';
  panel.style.display = 'block';

  const samePanelTarget =
    panel.dataset.phone === convo.phone &&
    panel.dataset.orderId === (convo.staged_order_id || '');

  // Always keep the docked bar sleek inside the chat pane so messages remain
  // legible; detailed billing, verification, and dispatch live in the centered
  // Order Workflow Modal (triggered in 1 click from the bar or Pending Bills).
  isEditingCharges = false;
  isEditingDeliveryAddress = false;
  const ident = conversationIdentity(convo);
  const collapsedSig = `${convo.order_stage}|${stagedStatus}|${staged.total || 0}|${convo.receipt_url || ''}|${staged.server_notes || ''}|${ident?.title || ''}`;
  if (!samePanelTarget || panel.dataset.view !== 'collapsed' || panel.dataset.collapsedSig !== collapsedSig) {
    panel.dataset.collapsedSig = collapsedSig;
    renderCollapsedStagingBar(panel, convo, deliveryConfirmed);
  }

  if (pendingAutoOpenOrderModal && pendingAutoOpenOrderModal.phone === convo.phone) {
    const reqStep = pendingAutoOpenOrderModal.step || null;
    pendingAutoOpenOrderModal = null;
    openOrderWorkflowModal(convo, reqStep);
  } else if (isStagingPanelOpened(convo)) {
    setStagingPanelOpened(convo, false);
    openOrderWorkflowModal(convo);
  }
}

function renderAwaitingChargesView(panel, convo) {
  if (!panel || !convo || !currentPhone || convo.phone !== currentPhone) return;
  panel.dataset.view = 'awaiting_charges';
  const staged = convo.staged_order || {};
  const isSameChatActive = () => !!currentPhone && currentPhone === convo.phone && panel.dataset.phone === convo.phone;
  const delivery = isDeliveryStaged(staged);
  const workspaceId = convo.workspace_id || staged.workspace_id || null;
  const chargesConfig = settingsStore.getExtraChargesConfig(workspaceId);
  const configuredPresets = (typeof settingsStore.getQuickAddChargePresets === 'function')
    ? settingsStore.getQuickAddChargePresets(workspaceId)
    : (Array.isArray(chargesConfig.presets) ? chargesConfig.presets : []);
  const defaultDeliveryPreset = configuredPresets.find(p => p.id === chargesConfig.defaultDeliveryPresetId) ||
    configuredPresets.find(p => p.autoApplyOnDelivery) ||
    configuredPresets.find(p => /delivery/i.test(p.name || '')) ||
    null;
  const fallbackPresets = [
    { id: 'fallback_delivery', name: 'Delivery Fee', type: 'fixed', amount: 1500 },
    { id: 'fallback_takeaway', name: 'Takeaway Pack', type: 'fixed', amount: 500 },
    { id: 'fallback_packaging', name: 'Packaging', type: 'fixed', amount: 1000 },
    { id: 'fallback_service', name: 'Service Fee', type: 'fixed', amount: 1000 }
  ];
  const quickPresets = configuredPresets.length > 0 ? configuredPresets : fallbackPresets;
  const deliveryPreset = defaultDeliveryPreset ||
    quickPresets.find(p => /delivery/i.test(p.name || '')) ||
    fallbackPresets[0];

  if (!isEditingCharges && pendingExtraCharges.length === 0 && Array.isArray(staged.extra_charges) && staged.extra_charges.length > 0) {
    pendingExtraCharges = JSON.parse(JSON.stringify(staged.extra_charges));
  }
  if (pendingOrderItems.length === 0 && Array.isArray(staged.items) && staged.items.length > 0) {
    pendingOrderItems = JSON.parse(JSON.stringify(staged.items));
  }

  // Delivery fee is selected for staff, not left for them to remember. If the
  // operator removes the preset, a localStorage marker stops the next render
  // putting it back and they can add an exception charge instead.
  const deliveryKey = `${convo.phone}:${staged.order_id || ''}`;
  const dismissedKey = `rms_ai_delivery_fee_removed_${staged.order_id || ''}`;
  const deliveryAlreadyOnBill = pendingExtraCharges.some(ch =>
    String(ch.name || '').toLowerCase() === String(deliveryPreset?.name || '').toLowerCase());
  if (delivery && !deliveryAlreadyOnBill &&
    deliveryPresetAutoAppliedKey !== deliveryKey &&
    localStorage.getItem(dismissedKey) !== '1' && deliveryPreset) {
    pendingExtraCharges.push({
      id: deliveryPreset.id || 'delivery_fee',
      name: deliveryPreset.name || 'Delivery Fee',
      type: deliveryPreset.type || 'fixed',
      amount: Number(deliveryPreset.amount || 0)
    });
    deliveryPresetAutoAppliedKey = deliveryKey;
  }

  const items = (pendingOrderItems.length > 0) ? pendingOrderItems : (staged.items || []);
  const subtotal = items.reduce((sum, it) => sum + (Number(it.unit_price || it.price || 0) * (Number(it.quantity) || 1)), 0);
  const taxRate = (Number(staged.subtotal) > 0 && Number(staged.tax) > 0)
    ? (Number(staged.tax) / Number(staged.subtotal))
    : 0;
  const tax = taxRate > 0 ? (Math.round(subtotal * taxRate * 100) / 100) : 0;
  const extraTotal = pendingExtraCharges.reduce((sum, ch) => sum + extraChargeValue(ch, subtotal), 0);
  const total = subtotal + tax + extraTotal;
  const tableLabel = sanitizeOrderDeliveryLabel(staged.table_label || staged.table || 'On-site', convo) || 'On-site';
  const isReEdit = (convo.order_stage === 'AWAITING_PAYMENT');

  const itemsHtml = items.map((it, idx) => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 0;border-bottom:1px solid var(--wa-border-soft, #2a3942);font-size:12px;color:var(--wa-text-3, #d1d7db);">
      <div style="display:flex;align-items:center;gap:6px;">
        <span style="font-weight:700;color:var(--wa-accent, #00a884);">${it.quantity}x</span>
        <span>${escapeHtml(it.name)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        <span style="font-weight:600;">${formatCurrency((Number(it.unit_price || it.price || 0)) * (Number(it.quantity) || 1))}</span>
        <div style="display:inline-flex;align-items:center;gap:3px;">
          <button type="button" class="btn-item-qty-minus" data-idx="${idx}" style="background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text, #e9edef);width:22px;height:22px;border-radius:4px;font-size:12px;font-weight:bold;cursor:pointer;display:flex;align-items:center;justify-content:center;">-</button>
          <button type="button" class="btn-item-qty-plus" data-idx="${idx}" style="background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text, #e9edef);width:22px;height:22px;border-radius:4px;font-size:12px;font-weight:bold;cursor:pointer;display:flex;align-items:center;justify-content:center;">+</button>
          <button type="button" class="btn-item-remove" data-idx="${idx}" style="background:none;border:none;color:var(--wa-danger, #EA4335);font-size:15px;cursor:pointer;padding:0 4px;margin-left:2px;" title="Remove item">✕</button>
        </div>
      </div>
    </div>
  `).join('');

  const chargesChips = pendingExtraCharges.map((ch, idx) => `
    <span style="display:inline-flex;align-items:center;gap:4px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-accent, #00a884);color:var(--wa-text, #e9edef);font-size:11.5px;padding:2px 8px;border-radius:12px;">
      <span>${escapeHtml(extraChargeLabel(ch))} (+${formatCurrency(extraChargeValue(ch, subtotal))})</span>
      <button type="button" class="btn-remove-charge" data-idx="${idx}" style="background:none;border:none;color:var(--wa-text-2, #8696a0);cursor:pointer;font-size:14px;padding:0;line-height:1;">✕</button>
    </span>
  `).join('');

  const quickPresetButtons = quickPresets.map(p => {
    const type = String(p.type || 'fixed').toLowerCase();
    const isPercent = type === 'percent' || type === 'percentage';
    const valueLabel = isPercent ? `${Number(p.amount || 0)}%` : formatCurrency(Number(p.amount || 0));
    const isDefault = delivery && p.id && deliveryPreset && p.id === deliveryPreset.id;
    return `<button type="button" class="btn-extra-preset" data-id="${escapeHtml(p.id || '')}" data-name="${escapeHtml(p.name || '')}" data-amount="${Number(p.amount || 0)}" data-type="${escapeHtml(type)}" style="background:${isDefault ? 'var(--wa-accent-bg-strong, #173d36)' : 'var(--wa-surface, #202c33)'};border:1px solid ${isDefault ? 'var(--wa-accent, #00a884)' : 'var(--wa-border, #3b4a54)'};color:var(--wa-text, #e9edef);border-radius:6px;font-size:11px;padding:3px 8px;cursor:pointer;">+${valueLabel} ${escapeHtml(p.name || '')}${isDefault ? ' • default' : ''}</button>`;
  }).join('');

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
          <span class="material-symbols-outlined" style="color:var(--wa-amber, #F59E0B);font-size:20px;">receipt_long</span>
          <span style="color:var(--wa-text, #e9edef);font-weight:700;font-size:14px;">${isReEdit ? 'Edit Order & Extra Charges' : 'Add Extra Charges & Send Bill'}</span>
          ${getStagingCustomerBadge(convo, staged.order_id || convo.staged_order_id || '')}
          <span style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(245,158,11,0.2);color:var(--wa-amber, #F59E0B);font-weight:600;max-width:100%;word-break:break-word;">${escapeHtml(tableLabel)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          ${isReEdit ? `
            <button type="button" id="btn-cancel-edit-charges" style="background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text-2, #8696a0);font-size:11.5px;padding:3px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;">
              <span class="material-symbols-outlined" style="font-size:14px;">arrow_back</span> Back
            </button>
          ` : ''}
          <button type="button" id="btn-close-staging-panel" style="background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text-2, #8696a0);font-size:11.5px;padding:3px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;" title="Minimize bill panel">
            <span class="material-symbols-outlined" style="font-size:15px;">expand_more</span> Minimize
          </button>
        </div>
      </div>

      ${renderDeliveryAddressSection(staged, delivery, convo)}

      <div style="background:var(--wa-surface, #202c33);border-radius:8px;padding:10px 12px;position:relative;">
        <div style="max-height:120px;overflow-y:auto;padding-right:2px;">
          ${itemsHtml || '<div style="color:var(--wa-text-2, #8696a0);font-size:12px;">No items on this order. Add an item below.</div>'}
        </div>
        <div class="ai-staging-row-wrap" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px;padding-top:6px;border-top:1px dashed var(--wa-border, #3b4a54);position:relative;">
          <div style="flex:2 1 140px;min-width:0;position:relative;">
            <input type="text" id="input-add-item-name" autocomplete="off" placeholder="Add food / drink to bill" style="width:100%;box-sizing:border-box;height:30px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 8px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
            <div id="item-autocomplete-dropdown" style="display:none;position:absolute;top:calc(100% + 4px);left:0;width:100%;min-width:220px;max-height:190px;overflow-y:auto;background:var(--wa-bg, #111b21);border:1px solid var(--wa-accent, #00a884);border-radius:8px;box-shadow:var(--wa-menu-shadow, 0 8px 24px rgba(0,0,0,0.85));z-index:9999;padding:2px 0;"></div>
          </div>
          <input type="number" id="input-add-item-qty" value="1" min="1" placeholder="Qty" style="width:52px;height:30px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 6px;color:var(--wa-text, #e9edef);font-size:12px;text-align:center;outline:none;" />
          <input type="number" id="input-add-item-price" placeholder="Price (₦)" style="flex:1 1 82px;min-width:0;height:30px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 8px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
          <button type="button" id="btn-add-order-item" style="height:30px;padding:0 10px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-accent, #00a884);border-radius:6px;color:var(--wa-accent, #00a884);font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">+ Add Item</button>
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:8px;padding-top:6px;border-top:1px solid var(--wa-border-soft, #2a3942);font-size:12.5px;font-weight:600;color:var(--wa-text, #e9edef);">
          <span>Subtotal:</span>
          <span>${formatCurrency(subtotal)}</span>
        </div>
        ${tax > 0 ? `
          <div style="display:flex;justify-content:space-between;margin-top:4px;font-size:12px;color:var(--wa-text-2, #8696a0);">
            <span>Tax (${Math.round(taxRate * 100)}%):</span>
            <span>${formatCurrency(tax)}</span>
          </div>
        ` : ''}
      </div>

      <div style="display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span style="font-size:11.5px;color:var(--wa-text-2, #8696a0);">Quick Add:</span>
          <select id="ai-charge-quick-select" style="height:26px;max-width:210px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 8px;color:var(--wa-text, #e9edef);font-size:11.5px;cursor:pointer;outline:none;">
            <option value="">Select preset charge...</option>
            ${quickPresets.map((p, idx) => {
    const type = String(p.type || 'fixed').toLowerCase();
    const isPercent = type === 'percent' || type === 'percentage';
    const valueLabel = isPercent ? `${Number(p.amount || 0)}%` : formatCurrency(Number(p.amount || 0));
    return `<option value="${idx}">+${valueLabel} ${escapeHtml(p.name || '')}</option>`;
  }).join('')}
          </select>
          ${quickPresetButtons}
        </div>

        <div class="ai-staging-row-wrap" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:2px;">
          <input type="text" id="input-charge-name" placeholder="Custom charge name" style="flex:2 1 130px;min-width:0;height:32px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 10px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
          <input type="number" id="input-charge-amount" placeholder="Amount (₦)" style="flex:1 1 90px;min-width:0;height:32px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;padding:0 10px;color:var(--wa-text, #e9edef);font-size:12px;outline:none;" />
          <button type="button" id="btn-add-charge" style="height:32px;padding:0 12px;background:var(--wa-surface-3, #3b4a54);border:none;border-radius:6px;color:var(--wa-text, #e9edef);font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;">+ Add</button>
        </div>

        ${chargesChips ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;">${chargesChips}</div>` : ''}
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:8px;border-top:1px solid var(--wa-border-soft, #2a3942);margin-top:2px;flex-wrap:wrap;gap:8px;">
        <div>
          <span style="font-size:12px;color:var(--wa-text-2, #8696a0);">Final Total: </span>
          <strong style="font-size:16px;color:var(--wa-accent, #00a884);">${formatCurrency(total)}</strong>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="btn-copy-charges-bill" style="height:36px;padding:0 12px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:8px;color:var(--wa-text, #e9edef);font-size:12.5px;font-weight:600;display:flex;align-items:center;gap:5px;cursor:pointer;" title="Copy complete bill breakdown to clipboard">
            <span class="material-symbols-outlined" style="font-size:17px;color:var(--wa-text-2, #8696a0);">content_copy</span>
            Copy Bill
          </button>
          <button type="button" id="btn-send-final-bill" style="height:36px;padding:0 16px;background:var(--wa-accent, #00a884);border:none;border-radius:8px;color:var(--wa-on-accent, #111b21);font-size:13px;font-weight:700;display:flex;align-items:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:18px;">send</span>
            Send Bill to Customer
          </button>
        </div>
      </div>
    </div>
  `;

  bindDeliveryAddressEditor(panel, convo, staged);

  const btnClosePanel = panel.querySelector('#btn-close-staging-panel');
  if (btnClosePanel) {
    btnClosePanel.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      isEditingCharges = false;
      pendingExtraCharges = [];
      pendingOrderItems = [];
      setStagingPanelOpened(convo, false);
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const btnCancel = panel.querySelector('#btn-cancel-edit-charges');
  if (btnCancel) {
    btnCancel.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      isEditingCharges = false;
      pendingExtraCharges = [];
      pendingOrderItems = [];
      panel.dataset.view = '';
      renderAwaitingPaymentView(panel, convo);
    });
  }

  // Item quantity adjustment and removal
  panel.querySelectorAll('.btn-item-qty-minus').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      const idx = Number(btn.dataset.idx);
      if (pendingOrderItems[idx].quantity > 1) {
        pendingOrderItems[idx].quantity -= 1;
      } else {
        pendingOrderItems.splice(idx, 1);
      }
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  });

  panel.querySelectorAll('.btn-item-qty-plus').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      const idx = Number(btn.dataset.idx);
      pendingOrderItems[idx].quantity = (Number(pendingOrderItems[idx].quantity) || 1) + 1;
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  });

  panel.querySelectorAll('.btn-item-remove').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      const idx = Number(btn.dataset.idx);
      pendingOrderItems.splice(idx, 1);
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  });

  const btnAddItem = panel.querySelector('#btn-add-order-item');
  const nameInput = panel.querySelector('#input-add-item-name');
  const qtyInput = panel.querySelector('#input-add-item-qty');
  const priceInput = panel.querySelector('#input-add-item-price');
  const autoDropdown = panel.querySelector('#item-autocomplete-dropdown');
  let selectedMenuItemId = null;
  let activeHighlightIndex = -1;

  if (nameInput && autoDropdown) {
    if (typeof inventoryStore !== 'undefined' && inventoryStore.getAll && inventoryStore.getAll().length === 0) {
      inventoryStore.syncWithBackend?.().catch?.(() => { });
    }

    const getAvailableMenuItems = () => {
      if (typeof inventoryStore === 'undefined' || !inventoryStore.getAll) return [];
      const all = inventoryStore.getAll();
      return all.filter(it => {
        if (it.isRawIngredient) return false;
        const p = Number(it.sellingPrice ?? it.selling_price ?? it.price ?? 0);
        return p > 0;
      });
    };

    const hideDropdown = () => {
      autoDropdown.style.display = 'none';
      autoDropdown.innerHTML = '';
      activeHighlightIndex = -1;
    };

    const selectItem = (item) => {
      if (!item) return;
      const price = Number(item.sellingPrice ?? item.selling_price ?? item.price ?? 0);
      nameInput.value = item.name || '';
      priceInput.value = price > 0 ? price : '';
      selectedMenuItemId = item.id || item.item_id || null;
      hideDropdown();
      if (qtyInput) {
        qtyInput.focus();
        qtyInput.select();
      }
    };

    const updateHighlight = () => {
      const rows = autoDropdown.querySelectorAll('.menu-suggest-row');
      rows.forEach((row, i) => {
        if (i === activeHighlightIndex) {
          row.style.background = 'var(--wa-surface-2, #2a3942)';
          row.scrollIntoView({ block: 'nearest' });
        } else {
          row.style.background = 'transparent';
        }
      });
    };

    nameInput.addEventListener('input', () => {
      const q = (nameInput.value || '').trim().toLowerCase();
      selectedMenuItemId = null;

      if (!q) {
        hideDropdown();
        return;
      }

      const menu = getAvailableMenuItems();
      const startsMatches = [];
      const containsMatches = [];

      for (const it of menu) {
        const n = (it.name || '').toLowerCase();
        const s = (it.sku || '').toLowerCase();
        if (n === q) {
          const p = Number(it.sellingPrice ?? it.selling_price ?? it.price ?? 0);
          if (p > 0 && !priceInput.value) {
            priceInput.value = p;
            selectedMenuItemId = it.id || it.item_id || null;
          }
        }
        if (n.startsWith(q) || s.startsWith(q)) {
          startsMatches.push(it);
        } else if (n.includes(q) || s.includes(q)) {
          containsMatches.push(it);
        }
      }

      const matches = [...startsMatches, ...containsMatches].slice(0, 8);
      if (matches.length === 0) {
        hideDropdown();
        return;
      }

      activeHighlightIndex = 0;
      autoDropdown.innerHTML = matches.map((item, idx) => {
        const price = Number(item.sellingPrice ?? item.selling_price ?? item.price ?? 0);
        return `
          <div class="menu-suggest-row" data-idx="${idx}" style="padding:7px 10px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--wa-divider, #202c33);font-size:12px;background:${idx === 0 ? 'var(--wa-surface-2, #2a3942)' : 'transparent'};transition:background 0.1s;">
            <div style="display:flex;align-items:center;gap:7px;min-width:0;">
              <span class="material-symbols-outlined" style="font-size:15px;color:var(--wa-accent, #00a884);flex-shrink:0;">restaurant_menu</span>
              <span style="color:var(--wa-text, #e9edef);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(item.name)}</span>
            </div>
            <span style="color:var(--wa-accent, #00a884);font-weight:700;font-size:12px;margin-left:8px;flex-shrink:0;">${formatCurrency(price)}</span>
          </div>
        `;
      }).join('');
      autoDropdown.style.display = 'block';

      autoDropdown.querySelectorAll('.menu-suggest-row').forEach((row, i) => {
        row.addEventListener('click', (e) => {
          e.stopPropagation();
          selectItem(matches[i]);
        });
        row.addEventListener('mouseenter', () => {
          activeHighlightIndex = i;
          updateHighlight();
        });
      });
    });

    nameInput.addEventListener('keydown', (e) => {
      const visible = autoDropdown.style.display === 'block';
      const rows = autoDropdown.querySelectorAll('.menu-suggest-row');
      if (visible && rows.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          activeHighlightIndex = (activeHighlightIndex + 1) % rows.length;
          updateHighlight();
          return;
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          activeHighlightIndex = (activeHighlightIndex - 1 + rows.length) % rows.length;
          updateHighlight();
          return;
        } else if (e.key === 'Enter' || e.key === 'Tab') {
          if (activeHighlightIndex >= 0 && activeHighlightIndex < rows.length) {
            e.preventDefault();
            rows[activeHighlightIndex].click();
            return;
          }
        } else if (e.key === 'Escape') {
          hideDropdown();
          return;
        }
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        if (btnAddItem) btnAddItem.click();
      }
    });

    qtyInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (btnAddItem) btnAddItem.click();
      }
    });

    priceInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (btnAddItem) btnAddItem.click();
      }
    });

    if (awaitingChargesDocClickCleanup) {
      try { awaitingChargesDocClickCleanup(); } catch (_) { }
      awaitingChargesDocClickCleanup = null;
    }
    const onDocClick = (e) => {
      if (!panel.contains(e.target)) {
        hideDropdown();
      } else if (!nameInput.contains(e.target) && !autoDropdown.contains(e.target)) {
        hideDropdown();
      }
    };
    document.addEventListener('click', onDocClick);
    awaitingChargesDocClickCleanup = () => document.removeEventListener('click', onDocClick);
  }

  if (btnAddItem) {
    btnAddItem.addEventListener('click', () => {
      const name = (nameInput.value || '').trim();
      const qty = Math.max(1, parseInt(qtyInput.value || '1', 10));
      const price = Number(priceInput.value || 0);
      if (!name || price <= 0) {
        showToast('Please enter an item name and valid price', 'warning');
        return;
      }
      const existing = pendingOrderItems.find(it => it.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        existing.quantity += qty;
      } else {
        pendingOrderItems.push({
          item_id: selectedMenuItemId || ('custom_' + Date.now()),
          name,
          quantity: qty,
          unit_price: price
        });
      }
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  }

  const applyQuickPreset = ({ id = '', name = '', type = 'fixed', amount = 0 }) => {
    if (!isSameChatActive()) return;
    const cleanName = String(name || '').trim();
    if (!cleanName) return;
    if (pendingExtraCharges.some(ch => String(ch.name || '').toLowerCase() === cleanName.toLowerCase())) {
      showToast(`${cleanName} is already on this bill.`, 'info');
      return;
    }
    pendingExtraCharges.push({ id, name: cleanName, type, amount: Number(amount || 0) });
    panel.dataset.view = '';
    renderAwaitingChargesView(panel, convo);
  };

  panel.querySelector('#ai-charge-quick-select')?.addEventListener('change', (e) => {
    if (!isSameChatActive()) return;
    const idx = parseInt(e.target.value, 10);
    e.target.value = '';
    if (isNaN(idx)) return;
    const preset = quickPresets[idx];
    if (preset) applyQuickPreset(preset);
  });

  panel.querySelectorAll('.btn-extra-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      applyQuickPreset({
        id: btn.dataset.id || '',
        name: btn.dataset.name || '',
        type: btn.dataset.type || 'fixed',
        amount: Number(btn.dataset.amount || 0)
      });
    });
  });

  panel.querySelectorAll('.btn-remove-charge').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      const idx = Number(btn.dataset.idx);
      const removed = pendingExtraCharges[idx];
      pendingExtraCharges.splice(idx, 1);
      if (delivery && removed && deliveryPreset &&
        String(removed.name || '').toLowerCase() === String(deliveryPreset.name || '').toLowerCase()) {
        // The operator made an explicit exception. Remember it for this order
        // so a polling re-render does not silently add the fee back.
        try {
          localStorage.setItem(`rms_ai_delivery_fee_removed_${staged.order_id || ''}`, '1');
        } catch (_) { }
        showToast('Delivery fee removed for this order. Add it back only if needed.', 'info');
      }
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  });

  const btnAdd = panel.querySelector('#btn-add-charge');
  if (btnAdd) {
    btnAdd.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      const nameInput = panel.querySelector('#input-charge-name');
      const amountInput = panel.querySelector('#input-charge-amount');
      const name = (nameInput.value || '').trim();
      const amount = Number(amountInput.value || 0);
      if (!name || amount <= 0) {
        showToast('Please enter a valid charge name and amount', 'warning');
        return;
      }
      pendingExtraCharges.push({ name, type: 'fixed', amount });
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  }

  const btnCopy = panel.querySelector('#btn-copy-charges-bill');
  if (btnCopy) {
    btnCopy.addEventListener('click', async () => {
      const text = buildLocalBillText(convo, pendingExtraCharges, pendingOrderItems);
      try {
        await navigator.clipboard.writeText(text);
        showToast('Bill copied to clipboard!', 'info');
      } catch (_) {
        showToast('Could not access clipboard', 'warning');
      }
    });
  }

  const btnSend = panel.querySelector('#btn-send-final-bill');
  if (btnSend) {
    btnSend.addEventListener('click', async () => {
      const targetPhone = convo.phone;
      const targetOrderId = staged.order_id || convo.staged_order_id || '';
      if (!targetPhone || !currentPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone || !targetOrderId) {
        showToast('Conversation changed. Please open this customer chat again before sending a bill.', 'warning');
        return;
      }
      btnSend.disabled = true;
      btnSend.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Sending...';

      let requestCompleted = false;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);

      try {
        const res = await aiStore.addCharges(targetPhone, pendingExtraCharges, {
          items: pendingOrderItems,
          orderId: targetOrderId,
          signal: controller.signal
        });
        clearTimeout(timeoutId);
        requestCompleted = true;

        if (res && res.delivered === false) {
          showToast(res.warning || 'Bill saved! WhatsApp is not connected. Reconnect WhatsApp or copy bill.', 'warning', 6000);
        } else {
          showToast('Final bill sent to customer on WhatsApp!', 'success');
        }

        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          isEditingCharges = false;
          panel.dataset.view = 'awaiting_payment';
          convo.order_stage = 'AWAITING_PAYMENT';
          if (!convo.staged_order) convo.staged_order = {};
          if (res && res.total) {
            convo.staged_order.total = res.total;
          } else {
            convo.staged_order.total = total;
          }
          if (pendingOrderItems.length > 0) {
            convo.staged_order.items = JSON.parse(JSON.stringify(pendingOrderItems));
          }
          convo.staged_order.extra_charges = JSON.parse(JSON.stringify(pendingExtraCharges));
          pendingExtraCharges = [];
          pendingOrderItems = [];

          renderAwaitingPaymentView(panel, convo);
          await loadConversation(targetPhone, true);
        }
        loadConversations();
      } catch (err) {
        clearTimeout(timeoutId);
        const isTimeout = err.name === 'AbortError' || (err.message && err.message.includes('abort'));

        try {
          const freshConvos = await aiStore.getConversations();
          const fresh = freshConvos && freshConvos.find(c => c.phone === targetPhone);
          if (fresh && (fresh.order_stage === 'AWAITING_PAYMENT' || fresh.order_stage === 'PAYMENT_SUBMITTED')) {
            requestCompleted = true;
            showToast('Bill saved and order stage updated! You can resend via WhatsApp or copy text.', 'info', 6000);
            if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
              isEditingCharges = false;
              pendingExtraCharges = [];
              pendingOrderItems = [];
              panel.dataset.view = 'awaiting_payment';
              renderAwaitingPaymentView(panel, fresh);
              await loadConversation(targetPhone, true);
            }
            return;
          }
        } catch (_) { }

        const errMsg = isTimeout
          ? 'Delivery timed out. Please verify WhatsApp connection or copy bill text.'
          : (err?.message || 'Failed to send bill');
        showToast(errMsg, 'error', 6000);

        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          btnSend.disabled = false;
          btnSend.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">send</span> Send Bill to Customer';
        }
      } finally {
        clearTimeout(timeoutId);
        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone && panel.dataset.view === 'awaiting_charges' && !requestCompleted) {
          btnSend.disabled = false;
          btnSend.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">send</span> Send Bill to Customer';
        }
      }
    });
  }
}

function renderPaymentSubmittedView(panel, convo) {
  if (!panel || !convo || !currentPhone || convo.phone !== currentPhone) return;
  panel.dataset.view = 'payment_submitted';
  const staged = convo.staged_order || {};
  const delivery = isDeliveryStaged(staged);
  const total = Number(staged.total || 0);
  const receiptUrl = convo.receipt_url || '';
  const orderLabel = sanitizeOrderDeliveryLabel(staged.table_label || staged.order_type || `Order #${staged.order_id || ''}`, convo);
  const isSameChatActive = () => !!currentPhone && currentPhone === convo.phone && panel.dataset.phone === convo.phone;

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
          <span class="material-symbols-outlined" style="color:var(--wa-accent, #00a884);font-size:22px;">verified</span>
          <span style="color:var(--wa-text, #e9edef);font-weight:700;font-size:14px;">Payment Receipt Verification</span>
          ${getStagingCustomerBadge(convo, staged.order_id || convo.staged_order_id || '')}
        </div>
        <button type="button" id="btn-minimize-receipt" style="background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text-2, #8696a0);font-size:11.5px;padding:3px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;font-family:inherit;flex-shrink:0;">
          <span class="material-symbols-outlined" style="font-size:15px;">expand_more</span> Minimize
        </button>
      </div>

      ${renderDeliveryAddressSection(staged, delivery, convo)}

      <div style="display:flex;gap:16px;align-items:center;background:var(--wa-surface, #202c33);padding:12px;border-radius:8px;">
        <div style="position:relative;cursor:pointer;flex-shrink:0;" id="receipt-preview-thumb">
          <img src="${escapeHtml(receiptUrl)}" alt="Payment Receipt" style="width:100px;height:100px;object-fit:cover;border-radius:8px;border:2px solid var(--wa-accent, #00a884);" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
          <a href="${escapeHtml(receiptUrl)}" target="_blank" rel="noopener" style="display:none;width:100px;height:100px;align-items:center;justify-content:center;border-radius:8px;border:2px solid var(--wa-border, #3b4a54);color:var(--wa-info, #53bdeb);font-size:11px;text-decoration:none;text-align:center;">Open receipt</a>
          <span style="position:absolute;bottom:4px;right:4px;background:rgba(0,0,0,0.75);color:#fff;border-radius:4px;padding:2px 5px;font-size:10px;display:flex;align-items:center;gap:2px;">
            <span class="material-symbols-outlined" style="font-size:12px;">zoom_in</span> View
          </span>
        </div>
        <div style="flex:1;display:flex;flex-direction:column;gap:4px;">
          <div style="font-size:12px;color:var(--wa-text-2, #8696a0);">Payment receipt uploaded</div>
          <div style="font-size:13px;color:var(--wa-text, #e9edef);">Order: <strong>${escapeHtml(orderLabel)}</strong></div>
          <div style="font-size:14px;margin-top:2px;">Expected Amount: <strong style="color:var(--wa-accent, #00a884);font-size:16px;">${formatCurrency(total)}</strong></div>
        </div>
      </div>

      <div style="display:flex;gap:10px;margin-top:4px;">
        <button type="button" id="btn-cancel-submitted-order" style="height:40px;padding:0 14px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-danger, #ea4335);border-radius:8px;color:var(--wa-danger, #ea4335);font-weight:700;font-size:12.5px;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;">cancel</span>
          Cancel Order
        </button>
        <button type="button" id="btn-reject-payment" style="flex:1;height:40px;background:var(--wa-danger-solid, #EA4335);border:none;border-radius:8px;color:#fff;font-weight:800;font-size:13px;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;font-weight:800;">close</span>
          Payment Not Confirmed
        </button>
        <button type="button" id="btn-confirm-payment" style="flex:1.2;height:40px;background:var(--wa-accent, #00a884);border:none;border-radius:8px;color:var(--wa-on-accent, #111b21);font-weight:800;font-size:13px;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;font-weight:800;">check_circle</span>
          Payment Confirmed
        </button>
      </div>
    </div>
  `;

  bindDeliveryAddressEditor(panel, convo, staged);

  const btnCancelSubmitted = panel.querySelector('#btn-cancel-submitted-order');
  if (btnCancelSubmitted) {
    btnCancelSubmitted.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      cancelStagedOrActiveOrder(convo, staged);
    });
  }

  const btnMin = panel.querySelector('#btn-minimize-receipt');
  if (btnMin) {
    btnMin.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      setStagingPanelOpened(convo, false);
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const thumb = panel.querySelector('#receipt-preview-thumb');
  if (thumb && receiptUrl) {
    thumb.addEventListener('click', () => openReceiptLightbox(receiptUrl));
  }

  const btnConf = panel.querySelector('#btn-confirm-payment');
  if (btnConf) {
    btnConf.addEventListener('click', async () => {
      const targetPhone = convo.phone;
      const targetOrderId = staged?.order_id || convo.staged_order_id || '';
      if (!targetPhone || !currentPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone || !targetOrderId) {
        showToast('Conversation changed. Please open this customer chat again before confirming payment.', 'warning');
        return;
      }
      const stagedSnapshot = JSON.parse(JSON.stringify(staged || convo.staged_order || {}));
      const convoSnapshot = { ...convo };
      btnConf.disabled = true;
      btnConf.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Confirming...';
      try {
        await aiStore.confirmPayment(targetPhone, 'WhatsApp Transfer', targetOrderId);
        showToast(delivery
          ? 'Payment confirmed! Order is being prepared for dispatch.'
          : 'Payment confirmed! Order sent to kitchen & active bills.', 'success');
        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          panel.dataset.view = '';
          await loadConversation(targetPhone);
        }
        loadConversations();
        if (currentPhone === targetPhone) {
          openAiPaymentConfirmedModal(convoSnapshot, stagedSnapshot);
        }
      } catch (err) {
        showToast(err?.message || 'Failed to confirm payment', 'error');
      } finally {
        if (btnConf && currentPhone === targetPhone) {
          btnConf.disabled = false;
          btnConf.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;font-weight:800;">check_circle</span> Payment Confirmed';
        }
      }
    });
  }

  const btnRej = panel.querySelector('#btn-reject-payment');
  if (btnRej) {
    btnRej.addEventListener('click', async () => {
      const targetPhone = convo.phone;
      const targetOrderId = staged?.order_id || convo.staged_order_id || '';
      if (!targetPhone || !currentPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone || !targetOrderId) {
        showToast('Conversation changed. Please open this customer chat again before rejecting payment.', 'warning');
        return;
      }
      btnRej.disabled = true;
      btnRej.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Rejecting...';
      try {
        await aiStore.rejectPayment(targetPhone, targetOrderId);
        showToast('Payment rejected. Customer prompted to retry.', 'info');
        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          panel.dataset.view = '';
          await loadConversation(targetPhone);
        }
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to reject payment', 'error');
      } finally {
        if (btnRej && currentPhone === targetPhone) {
          btnRej.disabled = false;
          btnRej.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;font-weight:800;">cancel</span> Payment Not Confirmed';
        }
      }
    });
  }
}

function renderAwaitingPaymentView(panel, convo) {
  if (!panel || !convo || !currentPhone || convo.phone !== currentPhone) return;
  panel.dataset.view = 'awaiting_payment';
  const staged = convo.staged_order || {};
  const delivery = isDeliveryStaged(staged);
  const total = Number(staged.total || 0);
  const extraCharges = staged.extra_charges || [];
  const tableLabel = sanitizeOrderDeliveryLabel(staged.table_label || staged.order_type || `Order #${staged.order_id || ''}`, convo);
  const isSameChatActive = () => !!currentPhone && currentPhone === convo.phone && panel.dataset.phone === convo.phone;

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;background:var(--wa-card, #182229);border-bottom:1px solid var(--wa-border-soft, #2a3942);">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
          <span class="material-symbols-outlined" style="color:var(--wa-accent, #00a884);font-size:22px;">hourglass_top</span>
          <span style="color:var(--wa-text, #e9edef);font-weight:700;font-size:14px;">Bill Sent • Awaiting Payment Receipt</span>
          ${getStagingCustomerBadge(convo, staged.order_id || convo.staged_order_id || '')}
          <span style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(0,168,132,0.2);color:var(--wa-accent, #00a884);font-weight:600;max-width:100%;word-break:break-word;">${escapeHtml(tableLabel)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          <button type="button" id="btn-re-edit-charges" style="background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text, #e9edef);font-size:11.5px;padding:4px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;">
            <span class="material-symbols-outlined" style="font-size:14px;">edit</span> Edit Charges
          </button>
          <button type="button" id="btn-close-staging-panel" style="background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text-2, #8696a0);font-size:11.5px;padding:4px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;">
            <span class="material-symbols-outlined" style="font-size:15px;">expand_more</span> Minimize
          </button>
        </div>
      </div>

      ${renderDeliveryAddressSection(staged, delivery, convo)}

      <div style="display:flex;justify-content:space-between;align-items:center;background:var(--wa-surface, #202c33);padding:10px 14px;border-radius:8px;">
        <div style="font-size:12.5px;color:var(--wa-text-3, #d1d7db);">
          <span>Total Payable: </span>
          <strong style="color:var(--wa-accent, #00a884);font-size:15px;margin-left:4px;">${formatCurrency(total)}</strong>
          ${extraCharges.length > 0 ? `<span style="font-size:11px;color:var(--wa-text-2, #8696a0);margin-left:8px;">(Includes ${extraCharges.length} extra charge${extraCharges.length > 1 ? 's' : ''})</span>` : ''}
        </div>
        <div style="font-size:12px;color:var(--wa-text-2, #8696a0);">
          Order #${escapeHtml(staged.order_id || '')}
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding-top:4px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="btn-resend-bill-wa" style="height:34px;padding:0 12px;background:var(--wa-surface-2, #2a3942);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;color:var(--wa-text, #e9edef);font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Resend bill to customer WhatsApp">
            <span class="material-symbols-outlined" style="font-size:16px;color:var(--wa-accent, #00a884);">send</span>
            Resend Bill via WhatsApp
          </button>
          <button type="button" id="btn-copy-staged-bill" style="height:34px;padding:0 12px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;color:var(--wa-text, #e9edef);font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Copy complete bill to clipboard">
            <span class="material-symbols-outlined" style="font-size:16px;color:var(--wa-text-2, #8696a0);">content_copy</span>
            Copy Bill Text
          </button>
          <button type="button" id="btn-cancel-staged-order" style="height:34px;padding:0 12px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-danger, #ea4335);border-radius:6px;color:var(--wa-danger, #ea4335);font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Cancel this staged order">
            <span class="material-symbols-outlined" style="font-size:16px;">cancel</span>
            Cancel Order
          </button>
        </div>

        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="btn-payment-unconfirmed" style="height:34px;padding:0 12px;background:var(--wa-danger-bg, #2a1f24);border:1px solid var(--wa-danger-border, #7f1d1d);border-radius:6px;color:var(--wa-red-text, #fca5a5);font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Notify customer that payment was not confirmed and prompt them to retry">
            <span class="material-symbols-outlined" style="font-size:16px;color:var(--wa-red-text, #f87171);">cancel</span>
            Payment Unconfirmed
          </button>
          <button type="button" id="btn-counter-paid-confirm" style="height:34px;padding:0 14px;background:var(--wa-accent, #00a884);border:none;border-radius:6px;color:var(--wa-on-accent, #111b21);font-size:12.5px;font-weight:700;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Confirm direct bank transfer received (if customer paid without sending receipt on chat)">
            <span class="material-symbols-outlined" style="font-size:17px;">check_circle</span>
            Confirm Bank Transfer Payment
          </button>
        </div>
      </div>
    </div>
  `;

  bindDeliveryAddressEditor(panel, convo, staged);

  const btnClosePanel = panel.querySelector('#btn-close-staging-panel');
  if (btnClosePanel) {
    btnClosePanel.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      setStagingPanelOpened(convo, false);
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const btnEdit = panel.querySelector('#btn-re-edit-charges');
  if (btnEdit) {
    btnEdit.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      isEditingCharges = true;
      panel.dataset.view = '';
      pendingExtraCharges = Array.isArray(staged.extra_charges)
        ? JSON.parse(JSON.stringify(staged.extra_charges))
        : [];
      pendingOrderItems = Array.isArray(staged.items)
        ? JSON.parse(JSON.stringify(staged.items))
        : [];
      renderAwaitingChargesView(panel, convo);
    });
  }

  const btnResend = panel.querySelector('#btn-resend-bill-wa');
  if (btnResend) {
    btnResend.addEventListener('click', async () => {
      const targetPhone = convo.phone;
      const targetOrderId = staged?.order_id || convo.staged_order_id || '';
      if (!targetPhone || !currentPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone || !targetOrderId) {
        showToast('Conversation changed. Please open this customer chat again before resending the bill.', 'warning');
        return;
      }
      btnResend.disabled = true;
      btnResend.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">sync</span> Sending...';
      try {
        const res = await aiStore.resendBill(targetPhone, targetOrderId);
        if (res && res.delivered === false) {
          showToast(res.warning || 'WhatsApp is not connected. Reconnect WhatsApp at top right or copy bill.', 'warning', 6000);
        } else {
          showToast('Bill resent to customer on WhatsApp!', 'success');
        }
        if (currentPhone === targetPhone) {
          await loadConversation(targetPhone);
        }
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Could not send via WhatsApp. Reconnect WhatsApp or copy bill.', 'error', 6000);
      } finally {
        if (currentPhone === targetPhone) {
          btnResend.disabled = false;
          btnResend.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;color:var(--wa-accent, #00a884);">send</span> Resend Bill via WhatsApp';
        }
      }
    });
  }

  const btnCopy = panel.querySelector('#btn-copy-staged-bill');
  if (btnCopy) {
    btnCopy.addEventListener('click', async () => {
      const text = buildLocalBillText(convo, staged.extra_charges || []);
      try {
        await navigator.clipboard.writeText(text);
        showToast('Bill copied to clipboard!', 'info');
      } catch (_) {
        showToast('Could not access clipboard', 'warning');
      }
    });
  }

  const btnReject = panel.querySelector('#btn-payment-unconfirmed');
  if (btnReject) {
    btnReject.addEventListener('click', async (e) => {
      const targetPhone = convo.phone;
      const targetOrderId = staged?.order_id || convo.staged_order_id || '';
      if (!targetPhone || !currentPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone || !targetOrderId) {
        showToast('Conversation changed. Please open this customer chat again.', 'warning');
        return;
      }
      const ok = await showConfirm(
        `Mark payment as unconfirmed for Order #${staged.order_id || ''}?\nThis will notify the customer to check with their bank or retry sending their receipt.`,
        e.currentTarget || btnReject,
        { danger: true, okLabel: 'Send Notice', cancelLabel: 'Cancel' }
      );
      if (!ok || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone) return;

      btnReject.disabled = true;
      btnReject.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">sync</span> Sending...';
      try {
        await aiStore.rejectPayment(targetPhone, targetOrderId);
        showToast('Payment marked unconfirmed. Customer notified to retry.', 'info');
        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          panel.dataset.view = '';
          await loadConversation(targetPhone);
        }
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to update payment status.', 'error');
      } finally {
        if (btnReject && currentPhone === targetPhone) {
          btnReject.disabled = false;
          btnReject.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;color:var(--wa-red-text, #f87171);">cancel</span> Payment Unconfirmed';
        }
      }
    });
  }

  const btnConfirmCounter = panel.querySelector('#btn-counter-paid-confirm');
  if (btnConfirmCounter) {
    btnConfirmCounter.addEventListener('click', async (e) => {
      const targetPhone = convo.phone;
      const targetOrderId = staged?.order_id || convo.staged_order_id || '';
      if (!targetPhone || !currentPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone || !targetOrderId) {
        showToast('Conversation changed. Please open this customer chat again.', 'warning');
        return;
      }
      const ok = await showConfirm(
        delivery
          ? `Confirm direct bank transfer of ${formatCurrency(total)} for delivery order #${staged.order_id || ''}?\nThis records the transfer and moves the order into the dispatch queue.`
          : `Confirm direct bank transfer of ${formatCurrency(total)} for Order #${staged.order_id || ''}?\nThis records the transfer and pushes the order to active bills and the kitchen.`,
        e.currentTarget || btnConfirmCounter,
        { okLabel: 'Confirm Transfer', cancelLabel: 'Cancel' }
      );
      if (!ok || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone) return;

      const stagedSnapshot = JSON.parse(JSON.stringify(staged || convo.staged_order || {}));
      const convoSnapshot = { ...convo };
      btnConfirmCounter.disabled = true;
      btnConfirmCounter.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">sync</span> Confirming...';
      try {
        await aiStore.confirmPayment(targetPhone, 'WhatsApp Transfer', targetOrderId);
        showToast(delivery
          ? 'Bank transfer confirmed! Order is being prepared for dispatch.'
          : 'Bank transfer confirmed! Order sent to kitchen and active bills.', 'success');
        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          panel.dataset.view = '';
          await loadConversation(targetPhone);
        }
        loadConversations();
        if (currentPhone === targetPhone) {
          openAiPaymentConfirmedModal(convoSnapshot, stagedSnapshot);
        }
      } catch (err) {
        showToast(err?.message || 'Failed to confirm payment', 'error');
      } finally {
        if (btnConfirmCounter && currentPhone === targetPhone) {
          btnConfirmCounter.disabled = false;
          btnConfirmCounter.innerHTML = '<span class="material-symbols-outlined" style="font-size:17px;">check_circle</span> Confirm Bank Transfer Payment';
        }
      }
    });
  }

  const btnCancelStaged = panel.querySelector('#btn-cancel-staged-order');
  if (btnCancelStaged) {
    btnCancelStaged.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      cancelStagedOrActiveOrder(convo, staged);
    });
  }
}

async function cancelStagedOrActiveOrder(convo, staged) {
  const targetPhone = convo?.phone || '';
  if (!targetPhone || !currentPhone || currentPhone !== targetPhone) {
    showToast('Conversation changed. Please open this customer chat again.', 'warning');
    return;
  }
  const orderId = staged?.order_id || convo?.staged_order_id;
  if (!orderId) {
    showToast('No active order to cancel', 'warning');
    return;
  }
  const total = Number(staged?.total || 0);
  const isPaid = convo?.order_stage === 'CONFIRMED' || total > 0;

  requestManagerApproval({
    action: 'VOID_ORDER',
    title: 'Authorize Order Cancellation',
    details: `Cancel Order #${orderId}?\nTotal: ${formatCurrency(total)}${isPaid ? '\n(If paid, a full refund of ' + formatCurrency(total) + ' will be processed)' : ''}\nThis voids the order, restores inventory, and updates the chat.`,
    requesterName: 'Staff',
    onApproved: async ({ manager, reason }) => {
      try {
        await api.put(`/orders/${encodeURIComponent(orderId)}/cancel`, {
          override_pin: manager?.pin || '',
          override_approval: manager?.approval || '',
          reason: reason || 'Cancelled from AI Assistant',
        });
        showToast(`Order #${orderId} cancelled.`, 'success');
        if (convo) {
          setStagingPanelOpened(convo, false);
          convo.staged_order_id = '';
          convo.order_stage = 'CANCELLED';
          convo.staged_order = null;
        }
        if (currentPhone === targetPhone) {
          const panel = document.getElementById('ai-chat-staging-panel');
          clearStagingPanel(panel);
          await loadConversation(targetPhone);
        }
        await loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to cancel order', 'error');
      }
    }
  });
}

function renderDeliveryConfirmedView(panel, convo) {
  if (!panel || !convo || !currentPhone || convo.phone !== currentPhone) return;
  panel.dataset.view = 'delivery_confirmed';
  const staged = convo.staged_order || {};
  const total = Number(staged.total || 0);
  const address = deliveryAddressForStaged(staged, convo);
  const status = String(staged.status || 'PENDING').toUpperCase();
  const alreadyDelivered = status === 'FULFILLED';
  const statusLabel = alreadyDelivered
    ? 'Delivered'
    : (status === 'PROCESSING' ? 'Preparing for dispatch' : 'Paid • Awaiting dispatch');
  const riderMatch = String(staged.server_notes || '').match(/Rider:\s*([^|]+)/i);
  const riderDetail = riderMatch ? riderMatch[1].trim() : '';
  const isSameChatActive = () => !!currentPhone && currentPhone === convo.phone && panel.dataset.phone === convo.phone;

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;background:var(--wa-card, #182229);border-bottom:1px solid var(--wa-border-soft, #2a3942);">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
          <span class="material-symbols-outlined" style="color:var(--wa-accent, #00a884);font-size:22px;">${alreadyDelivered ? 'task_alt' : 'delivery_dining'}</span>
          <span style="color:var(--wa-text, #e9edef);font-weight:700;font-size:14px;">Delivery Paid • ${escapeHtml(statusLabel)}</span>
          ${getStagingCustomerBadge(convo, staged.order_id || convo.staged_order_id || '')}
        </div>
        <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
          <span style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(0,168,132,0.2);color:var(--wa-accent, #00a884);font-weight:700;">PAID</span>
          <button type="button" id="btn-close-staging-panel" style="background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);color:var(--wa-text-2, #8696a0);font-size:11.5px;padding:3px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;">
            <span class="material-symbols-outlined" style="font-size:15px;">expand_more</span> Minimize
          </button>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;background:var(--wa-surface, #202c33);border-radius:8px;padding:10px 12px;">
        <div style="display:flex;flex-direction:column;gap:3px;min-width:0;flex:1;">
          <span style="font-size:11px;color:var(--wa-text-2, #8696a0);font-weight:600;">📍 Deliver to</span>
          <span style="font-size:12.5px;color:var(--wa-text, #e9edef);line-height:1.4;">${escapeHtml(address || 'Address not recorded')}</span>
        </div>
        <button type="button" id="btn-copy-delivery-address" style="flex-shrink:0;height:28px;padding:0 9px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:6px;color:var(--wa-info, #53bdeb);font-size:11px;font-weight:700;cursor:pointer;">Copy</button>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;background:var(--wa-surface, #202c33);padding:9px 12px;border-radius:8px;">
        <div style="font-size:12.5px;color:var(--wa-text-3, #d1d7db);">
          <span>Paid: </span>
          <strong style="color:var(--wa-accent, #00a884);font-size:15px;margin-left:4px;">${formatCurrency(total)}</strong>
        </div>
        <div style="font-size:12px;color:var(--wa-text-2, #8696a0);">Order #${escapeHtml(staged.order_id || '')}</div>
      </div>

      ${riderDetail ? `
        <div style="display:flex;align-items:flex-start;gap:8px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border-soft, #2a3942);border-radius:8px;padding:9px 12px;">
          <span class="material-symbols-outlined" style="font-size:17px;color:var(--wa-accent, #00a884);">two_wheeler</span>
          <div style="display:flex;flex-direction:column;gap:2px;min-width:0;">
            <span style="font-size:11px;color:var(--wa-text-2, #8696a0);font-weight:600;">Rider sent to customer</span>
            <span style="font-size:12px;color:var(--wa-text, #e9edef);">${escapeHtml(riderDetail)}</span>
          </div>
        </div>
      ` : ''}

      ${alreadyDelivered ? `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <div style="flex:1;display:flex;align-items:center;justify-content:center;gap:6px;height:38px;border-radius:8px;background:rgba(0,168,132,0.12);color:var(--wa-accent, #00a884);font-size:12.5px;font-weight:700;">
            <span class="material-symbols-outlined" style="font-size:18px;">task_alt</span> Order delivered
          </div>
          <button type="button" id="btn-delivery-print-receipt" style="height:38px;padding:0 12px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:8px;color:var(--wa-text, #e9edef);font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:17px;">receipt_long</span> Print Receipt
          </button>
        </div>
      ` : `
        <div style="display:flex;gap:8px;width:100%;">
          <button type="button" id="btn-send-rider" style="flex:1.4;height:38px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-accent, #00a884);border-radius:8px;color:var(--wa-accent, #00a884);font-size:12.5px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:18px;">two_wheeler</span>
            ${riderDetail ? 'Update Rider Details' : 'Send Rider Details'}
          </button>
          <button type="button" id="btn-delivery-print-receipt" style="flex:1;height:38px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-border, #3b4a54);border-radius:8px;color:var(--wa-text, #e9edef);font-size:12.5px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:17px;">receipt_long</span> Print Receipt
          </button>
        </div>
        <div style="display:flex;gap:8px;width:100%;">
          <button type="button" id="btn-cancel-delivery" style="flex:1;height:40px;background:var(--wa-surface, #202c33);border:1px solid var(--wa-danger, #ea4335);border-radius:8px;color:var(--wa-danger, #ea4335);font-size:12.5px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:18px;">cancel</span>
            Cancel Order
          </button>
          <button type="button" id="btn-mark-delivered" style="flex:1.5;height:40px;background:var(--wa-accent, #00a884);border:none;border-radius:8px;color:var(--wa-on-accent, #111b21);font-size:13px;font-weight:800;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:19px;font-weight:800;">task_alt</span>
            Mark as Delivered
          </button>
        </div>
        <div style="font-size:11px;color:var(--wa-text-2, #8696a0);line-height:1.35;text-align:center;">
          Closes the order and removes it from active bills.
        </div>
      `}
    </div>
  `;

  const btnClosePanel = panel.querySelector('#btn-close-staging-panel');
  if (btnClosePanel) {
    btnClosePanel.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      setStagingPanelOpened(convo, false);
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const btnCopy = panel.querySelector('#btn-copy-delivery-address');
  if (btnCopy) {
    btnCopy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(address || '');
        showToast('Delivery address copied.', 'info');
      } catch (_) {
        showToast('Could not access clipboard', 'warning');
      }
    });
  }

  const btnRider = panel.querySelector('#btn-send-rider');
  if (btnRider) {
    btnRider.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      openRiderDetailsModal(convo, staged);
    });
  }

  const btnPrintDelivery = panel.querySelector('#btn-delivery-print-receipt');
  if (btnPrintDelivery) {
    btnPrintDelivery.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      handleAiReceiptPrint(convo, staged, btnPrintDelivery);
    });
  }

  const btnCancelDelivery = panel.querySelector('#btn-cancel-delivery');
  if (btnCancelDelivery) {
    btnCancelDelivery.addEventListener('click', () => {
      if (!isSameChatActive()) return;
      cancelStagedOrActiveOrder(convo, staged);
    });
  }

  const btnDelivered = panel.querySelector('#btn-mark-delivered');
  if (btnDelivered) {
    btnDelivered.addEventListener('click', async (e) => {
      const targetPhone = convo.phone;
      if (!targetPhone || !currentPhone || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone) {
        showToast('Conversation changed. Please open this customer chat again.', 'warning');
        return;
      }
      const ok = await showConfirm(
        `Mark delivery order #${staged.order_id || ''} as Delivered?\n\nPayment of ${formatCurrency(total)} is already recorded. This closes the order and removes it from active bills. It cannot be undone from this chat.`,
        e.currentTarget || btnDelivered,
        { okLabel: 'Mark Delivered', cancelLabel: 'Cancel' }
      );
      if (!ok || currentPhone !== targetPhone || panel.dataset.phone !== targetPhone) return;

      btnDelivered.disabled = true;
      btnDelivered.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Closing order...';
      try {
        await aiStore.markDelivered(targetPhone);
        showToast('Order marked as delivered.', 'success');
        if (currentPhone === targetPhone && panel.dataset.phone === targetPhone) {
          panel.dataset.view = '';
          await loadConversation(targetPhone);
        }
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to mark order delivered', 'error');
      } finally {
        if (btnDelivered && currentPhone === targetPhone) {
          btnDelivered.disabled = false;
          btnDelivered.innerHTML = '<span class="material-symbols-outlined" style="font-size:19px;font-weight:800;">task_alt</span> Mark as Delivered';
        }
      }
    });
  }
}

// Stage 11 of the delivery flow: staff type the rider's name and number and the
// customer is told who is bringing the order. Kept in its own modal because it
// is a one-off hand-off — not something anybody should type into while
// scrolling the chat and trigger by accident.
function openRiderDetailsModal(convo, staged) {
  if (!convo?.phone || !currentPhone || convo.phone !== currentPhone) return;
  const merged = { ...convo, order_stage: 'CONFIRMED', staged_order: { ...(convo.staged_order || {}), ...(staged || {}) } };
  openOrderWorkflowModal(merged, 'dispatch');
}

function openReceiptLightbox(url) {
  let overlay = document.getElementById('ai-receipt-lightbox');
  if (overlay) overlay.remove();

  overlay = document.createElement('div');
  overlay.id = 'ai-receipt-lightbox';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.9);z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:center;touch-action:none;user-select:none;';

  overlay.innerHTML = `
    <div id="ai-lightbox-toolbar" style="position:fixed;top:14px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:6px;background:rgba(17,27,33,0.92);border:1px solid rgba(255,255,255,0.16);border-radius:999px;padding:6px 12px;z-index:2;box-shadow:0 8px 24px rgba(0,0,0,0.5);">
      <button type="button" id="ai-lb-out" title="Zoom out" style="width:32px;height:32px;border-radius:50%;border:none;background:rgba(255,255,255,0.12);color:#fff;font-size:18px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;">−</button>
      <button type="button" id="ai-lb-reset" title="Reset zoom (100%)" style="min-width:56px;height:32px;padding:0 10px;border-radius:999px;border:none;background:rgba(0,168,132,0.22);color:#e9edef;font-size:12.5px;font-weight:700;cursor:pointer;">100%</button>
      <button type="button" id="ai-lb-in" title="Zoom in" style="width:32px;height:32px;border-radius:50%;border:none;background:rgba(255,255,255,0.12);color:#fff;font-size:18px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;">+</button>
      <button type="button" id="ai-lb-close" title="Close" style="width:32px;height:32px;border-radius:50%;border:none;background:rgba(234,67,53,0.28);color:#fff;font-size:16px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;margin-left:4px;">✕</button>
    </div>
    <div id="ai-lightbox-stage" style="width:100vw;height:100vh;display:flex;align-items:center;justify-content:center;overflow:hidden;touch-action:none;cursor:zoom-in;">
      <img id="ai-lightbox-img" src="${escapeHtml(url)}" draggable="false" style="max-width:88vw;max-height:84vh;object-fit:contain;border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,0.8);transform-origin:center center;transition:transform 0.08s ease-out;will-change:transform;" />
    </div>
  `;
  document.body.appendChild(overlay);

  const stage = overlay.querySelector('#ai-lightbox-stage');
  const img = overlay.querySelector('#ai-lightbox-img');
  const btnOut = overlay.querySelector('#ai-lb-out');
  const btnIn = overlay.querySelector('#ai-lb-in');
  const btnReset = overlay.querySelector('#ai-lb-reset');
  const btnClose = overlay.querySelector('#ai-lb-close');

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let pinchStartDist = 0;
  let pinchStartScale = 1;
  let dragActive = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartTx = 0;
  let dragStartTy = 0;
  let movedDuringDrag = false;
  let lastTapAt = 0;

  const applyTransform = (animate = true) => {
    scale = Math.min(4, Math.max(0.5, scale));
    if (scale <= 1.02) {
      tx = 0;
      ty = 0;
    }
    img.style.transition = animate ? 'transform 0.12s ease-out' : 'none';
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    btnReset.textContent = `${Math.round(scale * 100)}%`;
    stage.style.cursor = scale > 1.02 ? (dragActive ? 'grabbing' : 'grab') : 'zoom-in';
  };

  const cleanupAndClose = () => {
    document.removeEventListener('keydown', onKeyDown);
    overlay.remove();
  };

  const onKeyDown = (ev) => {
    if (ev.key === 'Escape') cleanupAndClose();
    if (ev.key === '+' || ev.key === '=') { scale += 0.25; applyTransform(true); }
    if (ev.key === '-') { scale -= 0.25; applyTransform(true); }
    if (ev.key === '0') { scale = 1; tx = 0; ty = 0; applyTransform(true); }
  };
  document.addEventListener('keydown', onKeyDown);

  btnOut.addEventListener('click', (e) => { e.stopPropagation(); scale -= 0.25; applyTransform(true); });
  btnIn.addEventListener('click', (e) => { e.stopPropagation(); scale += 0.25; applyTransform(true); });
  btnReset.addEventListener('click', (e) => { e.stopPropagation(); scale = 1; tx = 0; ty = 0; applyTransform(true); });
  btnClose.addEventListener('click', (e) => { e.stopPropagation(); cleanupAndClose(); });

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.87;
    scale *= factor;
    applyTransform(false);
  }, { passive: false });

  stage.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    scale = scale > 1.1 ? 1 : 2.2;
    tx = 0;
    ty = 0;
    applyTransform(true);
  });

  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') return;
    if (e.target === stage && scale <= 1.02) {
      cleanupAndClose();
      return;
    }
    if (scale <= 1.02) return;
    dragActive = true;
    movedDuringDrag = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragStartTx = tx;
    dragStartTy = ty;
    applyTransform(false);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!dragActive || e.pointerType === 'touch') return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) movedDuringDrag = true;
    tx = dragStartTx + dx;
    ty = dragStartTy + dy;
    applyTransform(false);
  });

  stage.addEventListener('pointerup', () => { dragActive = false; });

  const touchDist = (t1, t2) => Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);

  stage.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      if (e.cancelable) e.preventDefault();
      dragActive = false;
      pinchStartDist = touchDist(e.touches[0], e.touches[1]);
      pinchStartScale = scale;
      return;
    }
    if (e.touches.length === 1) {
      const now = Date.now();
      if (now - lastTapAt < 280 && e.target === img) {
        if (e.cancelable) e.preventDefault();
        scale = scale > 1.1 ? 1 : 2.2;
        tx = 0;
        ty = 0;
        applyTransform(true);
        lastTapAt = 0;
        return;
      }
      lastTapAt = now;
      if (scale > 1.02) {
        dragActive = true;
        dragStartX = e.touches[0].clientX;
        dragStartY = e.touches[0].clientY;
        dragStartTx = tx;
        dragStartTy = ty;
      }
    }
  }, { passive: false });

  stage.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2 && pinchStartDist > 0) {
      if (e.cancelable) e.preventDefault();
      const d = touchDist(e.touches[0], e.touches[1]);
      scale = pinchStartScale * (d / pinchStartDist);
      applyTransform(false);
      return;
    }
    if (e.touches.length === 1 && dragActive && scale > 1.02) {
      if (e.cancelable) e.preventDefault();
      tx = dragStartTx + (e.touches[0].clientX - dragStartX);
      ty = dragStartTy + (e.touches[0].clientY - dragStartY);
      applyTransform(false);
    }
  }, { passive: false });

  stage.addEventListener('touchend', (e) => {
    if (e.touches.length < 2) pinchStartDist = 0;
    if (e.touches.length === 0) dragActive = false;
    if (e.target === stage && !movedDuringDrag && scale <= 1.02 && e.touches.length === 0) {
      cleanupAndClose();
    }
  });
}

function buildAiReceiptPayload(convo, staged = {}) {
  const s = staged || {};
  const items = Array.isArray(s.items) ? s.items : [];
  const rawCharges = Array.isArray(s.extra_charges) ? s.extra_charges : (Array.isArray(s.extraCharges) ? s.extraCharges : []);
  const computedSub = items.reduce((sum, it) => sum + ((Number(it.unit_price ?? it.price) || 0) * (Number(it.quantity ?? it.qty) || 1)), 0);
  const subtotal = Number(s.subtotal) > 0 ? Number(s.subtotal) : computedSub;
  const tax = Number(s.tax || 0);
  const computedExtra = rawCharges.reduce((sum, ch) => sum + extraChargeValue(ch, subtotal), 0);
  const extraChargesTotal = Number(s.extra_charges_total ?? s.extraChargesTotal ?? 0) > 0
    ? Number(s.extra_charges_total ?? s.extraChargesTotal)
    : Number(computedExtra.toFixed(2));
  const total = Number(s.total) > 0 ? Number(s.total) : Number((subtotal + tax + extraChargesTotal).toFixed(2));
  const delivery = isDeliveryStaged(s);
  const oType = String(s.order_type || (delivery ? 'DELIVERY' : 'DINE_IN')).toUpperCase();
  const ident = conversationIdentity(convo || {});
  const tableVal = delivery
    ? (`Delivery: ${deliveryAddressForStaged(s, convo) || convo?.customer_name || ident.number || 'Guest'}`)
    : (sanitizeOrderDeliveryLabel(s.table_label || s.table || '', convo) || (oType === 'PICKUP' ? 'Pickup' : 'WhatsApp'));

  return {
    orderId: s.order_id || convo?.staged_order_id || 'WHATSAPP',
    items: items.map(it => ({
      name: it.name || 'Item',
      unit_price: Number(it.unit_price ?? it.price ?? 0),
      price: Number(it.unit_price ?? it.price ?? 0),
      quantity: Number(it.quantity ?? it.qty ?? 1),
      qty: Number(it.quantity ?? it.qty ?? 1),
      notes: it.notes || '',
    })),
    subtotal,
    tax,
    extraCharges: rawCharges,
    extraChargesTotal,
    total,
    paymentMethod: 'WhatsApp Transfer',
    table: tableVal,
    orderType: oType,
    waiter: s.waiter_name || convo?.customer_name || 'WhatsApp AI',
    amountPaid: total,
    calculatedTip: 0,
  };
}

async function handleAiReceiptPrint(convo, staged, btnEl = null) {
  const origHtml = btnEl ? btnEl.innerHTML : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = '<span class="material-symbols-outlined" style="font-size:17px;">sync</span> Printing...';
  }
  try {
    const payload = buildAiReceiptPayload(convo, staged);
    const wsId = staged?.workspace_id || convo?.workspace_id || 'WHATSAPP';
    let ok = await printReceipt(payload, wsId);
    if (!ok && wsId !== 'RESTAURANT') {
      ok = await printReceipt(payload, 'RESTAURANT');
    }
    if (ok) {
      showToast('Receipt sent to printer!', 'success');
    } else {
      showToast('Printer not connected — check printer settings or reprint from Transactions.', 'warning');
    }
    return ok;
  } catch (err) {
    showToast(err?.message || 'Failed to print receipt', 'error');
    return false;
  } finally {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.innerHTML = origHtml;
    }
  }
}

function ensureOrderWorkflowModalStyles() {
  if (document.getElementById('ai-order-wf-styles')) return;
  const st = document.createElement('style');
  st.id = 'ai-order-wf-styles';
  st.textContent = `
    #ai-order-workflow-modal {
      position: fixed;
      inset: 0;
      z-index: 99990;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(9, 13, 20, 0.68);
      backdrop-filter: blur(6px);
      padding: 16px;
    }
    .ai-wf-dialog {
      zoom: var(--ui-font-scale, 1);
      width: min(600px, 95vw);
      max-height: 90vh;
      background: var(--wa-bg, #111b21);
      color: var(--wa-text, #e9edef);
      border-radius: 20px;
      border: none;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.52);
    }
    .ai-wf-header {
      padding: 16px 20px;
      background: var(--wa-surface, #202c33);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-shrink: 0;
    }
    .ai-wf-steps {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
      padding: 10px 20px;
      background: var(--wa-card, #182229);
      flex-shrink: 0;
    }
    .ai-wf-step-btn {
      border: none;
      border-radius: 10px;
      padding: 8px 10px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      background: transparent;
      color: var(--wa-text-2, #8696a0);
      transition: background 0.15s, color 0.15s;
    }
    .ai-wf-step-btn.is-active {
      background: var(--wa-accent, #00a884);
      color: var(--wa-on-accent, #111b21);
    }
    .ai-wf-step-btn.is-done:not(.is-active) {
      background: rgba(0, 168, 132, 0.12);
      color: var(--wa-accent, #00a884);
    }
    .ai-wf-step-btn:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }
    .ai-wf-body {
      flex: 1;
      overflow-y: auto;
      padding: 16px 20px 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .ai-wf-card {
      background: var(--wa-surface, #202c33);
      border-radius: 14px;
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ai-wf-input {
      height: 36px;
      background: var(--wa-input-bg, #2a3942);
      border: 1px solid var(--wa-border-soft, #2a3942);
      border-radius: 9px;
      padding: 0 11px;
      color: var(--wa-text, #e9edef);
      font-size: 12.5px;
      outline: none;
      width: 100%;
      box-sizing: border-box;
    }
    .ai-wf-input:focus {
      border-color: var(--wa-accent, #00a884);
    }
    .ai-wf-btn {
      border: none;
      border-radius: 10px;
      height: 40px;
      padding: 0 16px;
      font-size: 13px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      cursor: pointer;
      transition: filter 0.15s, transform 0.1s;
    }
    .ai-wf-btn:hover:not(:disabled) { filter: brightness(1.06); }
    .ai-wf-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    .ai-wf-btn--primary {
      background: var(--wa-accent, #00a884);
      color: var(--wa-on-accent, #111b21);
      font-weight: 800;
    }
    .ai-wf-btn--tonal {
      background: var(--wa-surface-2, #2a3942);
      color: var(--wa-text, #e9edef);
    }
    .ai-wf-btn--danger {
      background: var(--wa-danger-bg, rgba(239, 68, 68, 0.14));
      color: var(--wa-red-text, #fca5a5);
    }
  `;
  document.head.appendChild(st);
}

function openOrderWorkflowModal(initialConvo, requestedStep = null) {
  const convo = initialConvo || (cachedConvos || []).find(c => c.phone === currentPhone);
  if (!convo?.phone || !currentPhone || convo.phone !== currentPhone) return;
  const stagedInit = convo.staged_order || {};
  if (!stagedInit.order_id && !convo.staged_order_id) return;

  ensureOrderWorkflowModalStyles();
  const existing = document.getElementById('ai-order-workflow-modal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'ai-order-workflow-modal';
  document.body.appendChild(overlay);

  let liveConvo = JSON.parse(JSON.stringify(convo));
  let activeStep = requestedStep;
  let draftCharges = Array.isArray(liveConvo.staged_order?.extra_charges)
    ? JSON.parse(JSON.stringify(liveConvo.staged_order.extra_charges))
    : [];
  let draftItems = Array.isArray(liveConvo.staged_order?.items)
    ? JSON.parse(JSON.stringify(liveConvo.staged_order.items))
    : [];
  let editingAddress = false;
  let editingRider = false;
  let modalDocClickCleanup = null;

  const defaultStepForStage = (c) => {
    const stage = String(c?.order_stage || '').toUpperCase();
    if (stage === 'CONFIRMED') return 'dispatch';
    if (stage === 'AWAITING_PAYMENT' || stage === 'PAYMENT_SUBMITTED') return 'payment';
    return 'bill';
  };
  if (!activeStep) activeStep = defaultStepForStage(liveConvo);

  const closeModal = () => {
    if (modalDocClickCleanup) {
      try { modalDocClickCleanup(); } catch (_) { }
      modalDocClickCleanup = null;
    }
    document.removeEventListener('keydown', onEsc);
    overlay.remove();
  };
  const onEsc = (ev) => {
    if (ev.key === 'Escape' && !document.getElementById('ai-receipt-lightbox')) {
      closeModal();
    }
  };
  document.addEventListener('keydown', onEsc);
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) closeModal();
  });

  const renderModal = () => {
    if (!overlay.isConnected) return;
    if (modalDocClickCleanup) {
      try { modalDocClickCleanup(); } catch (_) { }
      modalDocClickCleanup = null;
    }

    const staged = liveConvo.staged_order || {};
    const orderId = staged.order_id || liveConvo.staged_order_id || '';
    const stage = String(liveConvo.order_stage || '').toUpperCase();
    const orderStatus = String(staged.status || '').toUpperCase();
    const isPaid = stage === 'CONFIRMED';
    const isDelivered = orderStatus === 'FULFILLED';
    const delivery = isDeliveryStaged(staged);
    const isPickup = isPickupStaged(staged);
    const ident = conversationIdentity(liveConvo);
    const customerLabel = ident ? (ident.hasName && ident.number ? `${ident.name} · ${ident.number}` : ident.title) : liveConvo.phone;
    const typeLabel = delivery
      ? 'Delivery'
      : (isPickup ? 'Pickup' : (sanitizeOrderDeliveryLabel(staged.table_label || 'Dine-in', liveConvo) || 'Dine-in'));

    const workspaceId = staged.workspace_id || liveConvo.workspace_id || 'RESTAURANT';
    const chargesConfig = (typeof settingsStore.getExtraChargesConfig === 'function')
      ? settingsStore.getExtraChargesConfig(workspaceId)
      : {};
    const configuredPresets = (typeof settingsStore.getQuickAddChargePresets === 'function')
      ? settingsStore.getQuickAddChargePresets(workspaceId)
      : (Array.isArray(chargesConfig.presets) ? chargesConfig.presets : []);
    const defaultDeliveryPreset = configuredPresets.find(p => p.id === chargesConfig.defaultDeliveryPresetId) ||
      configuredPresets.find(p => p.autoApplyOnDelivery) ||
      configuredPresets.find(p => /delivery/i.test(p.name || '')) || null;
    const fallbackPresets = [
      { id: 'fallback_delivery', name: 'Delivery Fee', type: 'fixed', amount: 1500 },
      { id: 'fallback_packaging', name: 'Packaging', type: 'fixed', amount: 1000 },
      { id: 'fallback_service', name: 'Service Fee', type: 'fixed', amount: 1000 }
    ];
    const quickPresets = configuredPresets.length > 0 ? configuredPresets : fallbackPresets;
    const deliveryPreset = defaultDeliveryPreset || quickPresets.find(p => /delivery/i.test(p.name || '')) || fallbackPresets[0];

    if (activeStep === 'bill' && delivery && deliveryPreset && draftCharges.length === 0 && stage === 'AWAITING_CHARGES') {
      const dismissedKey = `rms_ai_delivery_fee_removed_${orderId}`;
      if (localStorage.getItem(dismissedKey) !== '1') {
        draftCharges.push({
          id: deliveryPreset.id || 'delivery_fee',
          name: deliveryPreset.name || 'Delivery Fee',
          type: deliveryPreset.type || 'fixed',
          amount: Number(deliveryPreset.amount || 0),
        });
      }
    }

    const items = draftItems.length > 0 ? draftItems : (staged.items || []);
    const activeCharges = activeStep === 'bill' ? draftCharges : (Array.isArray(staged.extra_charges) ? staged.extra_charges : draftCharges);
    const subtotal = items.reduce((s, it) => s + (Number(it.unit_price || it.price || 0) * (Number(it.quantity) || 1)), 0);
    const taxRate = (Number(staged.subtotal) > 0 && Number(staged.tax) > 0) ? (Number(staged.tax) / Number(staged.subtotal)) : 0;
    const tax = taxRate > 0 ? (Math.round(subtotal * taxRate * 100) / 100) : 0;
    const extraTotal = activeCharges.reduce((s, c) => s + extraChargeValue(c, subtotal), 0);
    const liveTotal = activeStep === 'bill' ? (subtotal + tax + extraTotal) : Number(staged.total || (subtotal + tax + extraTotal));

    const address = deliveryAddressForStaged(staged, liveConvo);
    const receiptUrl = liveConvo.receipt_url || '';
    const bank = resolveEffectiveWhatsAppBank();
    const riderMatch = String(staged.server_notes || '').match(/Rider:\s*([^|]+)/i);
    const riderDetail = riderMatch ? riderMatch[1].trim() : '';

    let deliveryBlockHtml = '';
    if (delivery && !isDelivered) {
      if (editingAddress) {
        const parts = splitDeliveryAddress(address);
        const prefillPhone = parts.customerPhone || ident.number || '';
        deliveryBlockHtml = `
          <div class="ai-wf-card">
            <div style="font-size:12px;font-weight:700;color:var(--wa-accent, #00a884);">Edit Delivery Details</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
              <input id="ai-delivery-name-input" class="ai-wf-input" type="text" value="${escapeHtml(parts.customerName || ident.name || '')}" placeholder="Customer name" />
              <input id="ai-delivery-phone-input" class="ai-wf-input" type="text" value="${escapeHtml(parts.customerPhone || prefillPhone)}" placeholder="Call line or WhatsApp" />
            </div>
            <input id="ai-delivery-address-input" class="ai-wf-input" type="text" value="${escapeHtml(parts.base)}" placeholder="Street number & name (e.g. 12B Admiralty Way)" />
            <input id="ai-delivery-landmark-input" class="ai-wf-input" type="text" value="${escapeHtml(parts.landmark)}" placeholder="Optional landmark (e.g. Beside GTBank)" />
            <div style="display:flex;justify-content:flex-end;gap:8px;">
              <button type="button" id="wf-addr-cancel" class="ai-wf-btn ai-wf-btn--tonal" style="height:32px;padding:0 12px;font-size:12px;">Cancel</button>
              <button type="button" id="wf-addr-save" class="ai-wf-btn ai-wf-btn--primary" style="height:32px;padding:0 14px;font-size:12px;">Save Details</button>
            </div>
          </div>
        `;
      } else {
        deliveryBlockHtml = `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;background:var(--wa-surface, #202c33);border-radius:12px;padding:10px 14px;">
            <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1;">
              <span class="material-symbols-outlined" style="font-size:18px;color:var(--wa-accent, #00a884);flex-shrink:0;">location_on</span>
              <span style="font-size:12.5px;color:var(--wa-text, #e9edef);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(address || 'Not provided')}">${escapeHtml(address || 'Delivery address not provided')}</span>
            </div>
            <button type="button" id="wf-addr-edit" style="background:none;border:none;color:var(--wa-info, #53bdeb);font-size:12px;font-weight:700;cursor:pointer;flex-shrink:0;">Edit</button>
          </div>
        `;
      }
    }

    let stepContentHtml = '';
    if (activeStep === 'bill') {
      const itemsHtml = items.map((it, idx) => {
        const linePrice = Number(it.unit_price || it.price || 0) * (Number(it.quantity) || 1);
        return `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 0;">
            <span style="font-size:13px;font-weight:600;color:var(--wa-text, #e9edef);flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(it.name)}</span>
            <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
              <button type="button" class="wf-qty-dec" data-idx="${idx}" style="width:24px;height:24px;border-radius:6px;border:none;background:var(--wa-surface-2, #2a3942);color:var(--wa-text, #e9edef);font-weight:700;cursor:pointer;">-</button>
              <span style="font-size:12.5px;font-weight:700;min-width:20px;text-align:center;">${Number(it.quantity || 1)}</span>
              <button type="button" class="wf-qty-inc" data-idx="${idx}" style="width:24px;height:24px;border-radius:6px;border:none;background:var(--wa-surface-2, #2a3942);color:var(--wa-text, #e9edef);font-weight:700;cursor:pointer;">+</button>
              <span style="min-width:74px;text-align:right;font-size:12.5px;font-weight:700;color:var(--wa-text, #e9edef);">${formatCurrency(linePrice)}</span>
              <button type="button" class="wf-item-del" data-idx="${idx}" title="Remove" style="background:none;border:none;color:var(--wa-red-text, #fca5a5);cursor:pointer;font-size:14px;">✕</button>
            </div>
          </div>
        `;
      }).join('');

      const visiblePresets = isPickup
        ? quickPresets.filter(p => !/delivery|dispatch|rider/i.test(p.name || ''))
        : quickPresets;
      const presetPillsHtml = visiblePresets.map(p => {
        const pName = String(p.name || '').trim();
        const isActivePreset = draftCharges.some(ch => String(ch.name || '').toLowerCase() === pName.toLowerCase());
        const type = String(p.type || 'fixed').toLowerCase();
        const valText = (type === 'percent' || type === 'percentage') ? `${Number(p.amount || 0)}%` : formatCurrency(Number(p.amount || 0));
        return `
          <button type="button" class="wf-preset-toggle" data-id="${escapeHtml(p.id || '')}" data-name="${escapeHtml(pName)}" data-amount="${Number(p.amount || 0)}" data-type="${escapeHtml(type)}"
            style="border:none;border-radius:999px;padding:5px 11px;font-size:11.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;gap:4px;background:${isActivePreset ? 'var(--wa-accent, #00a884)' : 'var(--wa-surface-2, #2a3942)'};color:${isActivePreset ? 'var(--wa-on-accent, #111b21)' : 'var(--wa-text, #e9edef)'};">
            <span>${isActivePreset ? '✓' : '+'} ${escapeHtml(pName)} (${valText})</span>
          </button>
        `;
      }).join('');

      const customChargeChips = draftCharges.map((ch, idx) => `
        <span style="display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;background:rgba(0,168,132,0.14);color:var(--wa-accent, #00a884);font-size:11.5px;font-weight:700;">
          ${escapeHtml(extraChargeLabel(ch))}: +${formatCurrency(extraChargeValue(ch, subtotal))}
          <button type="button" class="wf-charge-del" data-idx="${idx}" style="background:none;border:none;color:var(--wa-red-text, #fca5a5);cursor:pointer;font-size:12px;padding:0 2px;">✕</button>
        </span>
      `).join('');

      stepContentHtml = `
        <div class="ai-wf-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;color:var(--wa-text-2, #8696a0);">Items (${items.length})</span>
            <span style="font-size:12.5px;font-weight:700;color:var(--wa-text, #e9edef);">Subtotal ${formatCurrency(subtotal)}${tax > 0 ? ` + Tax ${formatCurrency(tax)}` : ''}</span>
          </div>
          <div style="max-height:150px;overflow-y:auto;">${itemsHtml || '<div style="font-size:12.5px;color:var(--wa-text-2);">No items yet.</div>'}</div>
          <div style="display:flex;gap:6px;align-items:center;position:relative;margin-top:2px;">
            <div style="flex:2;position:relative;">
              <input id="input-add-item-name" class="ai-wf-input" style="height:32px;" autocomplete="off" placeholder="+ Add food / drink from menu..." />
              <div id="item-autocomplete-dropdown" style="display:none;position:absolute;top:calc(100% + 4px);left:0;width:100%;max-height:170px;overflow-y:auto;background:var(--wa-bg, #111b21);border-radius:10px;box-shadow:var(--wa-menu-shadow, 0 8px 24px rgba(0,0,0,0.6));z-index:99;"></div>
            </div>
            <input id="input-add-item-qty" class="ai-wf-input" type="number" min="1" value="1" style="width:54px;height:32px;text-align:center;" />
            <input id="input-add-item-price" class="ai-wf-input" type="number" placeholder="₦ Price" style="width:90px;height:32px;" />
            <button type="button" id="wf-add-item-btn" class="ai-wf-btn ai-wf-btn--tonal" style="height:32px;padding:0 12px;font-size:12px;">Add</button>
          </div>
        </div>

        <div class="ai-wf-card">
          <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.04em;color:var(--wa-text-2, #8696a0);">${isPickup ? 'Extra Fees (Optional)' : 'Delivery &amp; Extra Fees'}</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;">${presetPillsHtml}</div>
          <div style="display:flex;gap:6px;align-items:center;">
            <input id="wf-charge-name" class="ai-wf-input" style="height:32px;flex:2;" placeholder="Custom fee name (e.g. Dispatch rider)" />
            <input id="wf-charge-amt" class="ai-wf-input" type="number" style="height:32px;flex:1;" placeholder="₦ Amount" />
            <button type="button" id="wf-add-charge-btn" class="ai-wf-btn ai-wf-btn--tonal" style="height:32px;padding:0 12px;font-size:12px;">+ Fee</button>
          </div>
          ${customChargeChips ? `<div style="display:flex;flex-wrap:wrap;gap:6px;">${customChargeChips}</div>` : ''}
        </div>

        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
          <div style="display:flex;gap:8px;">
            <button type="button" id="wf-copy-bill" class="ai-wf-btn ai-wf-btn--tonal" style="height:38px;padding:0 12px;font-size:12px;">Copy Bill</button>
            <button type="button" id="wf-cancel-order" class="ai-wf-btn ai-wf-btn--danger" style="height:38px;padding:0 12px;font-size:12px;">Cancel Order</button>
          </div>
          <button type="button" id="btn-send-final-bill" class="ai-wf-btn ai-wf-btn--primary" style="flex:1;min-width:190px;">
            <span class="material-symbols-outlined" style="font-size:18px;">send</span> Send Bill (${formatCurrency(liveTotal)})
          </button>
        </div>
      `;
    } else if (activeStep === 'payment') {
      const hasReceipt = stage === 'PAYMENT_SUBMITTED' || !!receiptUrl;
      const bankLine = bank.accountNumber
        ? `${bank.bankName ? bank.bankName + ' · ' : ''}${bank.accountNumber}${bank.accountName ? ' (' + bank.accountName + ')' : ''}`
        : 'Bank transfer account configured in Settings';

      stepContentHtml = `
        ${hasReceipt ? `
          <div class="ai-wf-card" style="flex-direction:row;align-items:center;gap:16px;flex-wrap:wrap;">
            <div id="receipt-preview-thumb" style="position:relative;cursor:pointer;flex-shrink:0;">
              <img src="${escapeHtml(receiptUrl)}" alt="Payment Receipt" style="width:140px;height:150px;object-fit:cover;border-radius:12px;box-shadow:0 4px 16px rgba(0,0,0,0.28);" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
              <a href="${escapeHtml(receiptUrl)}" target="_blank" rel="noopener" style="display:none;width:140px;height:150px;align-items:center;justify-content:center;border-radius:12px;background:var(--wa-surface-2, #2a3942);color:var(--wa-info, #53bdeb);font-size:12px;font-weight:700;text-decoration:none;">Open Receipt</a>
              <span style="position:absolute;bottom:8px;right:8px;background:rgba(0,0,0,0.75);color:#fff;border-radius:6px;padding:3px 7px;font-size:10.5px;font-weight:700;display:inline-flex;align-items:center;gap:3px;">
                <span class="material-symbols-outlined" style="font-size:13px;">zoom_in</span> Zoom
              </span>
            </div>
            <div style="flex:1;min-width:190px;display:flex;flex-direction:column;gap:8px;">
              <span style="font-size:11.5px;font-weight:800;text-transform:uppercase;color:var(--wa-accent, #00a884);letter-spacing:0.04em;">Customer Receipt Uploaded</span>
              <div style="font-size:13px;color:var(--wa-text-2, #8696a0);">Verify that <strong style="color:var(--wa-text, #e9edef);font-size:17px;">${formatCurrency(liveTotal)}</strong> arrived in <span style="color:var(--wa-text, #e9edef);">${escapeHtml(bankLine)}</span>.</div>
              <div style="display:flex;gap:8px;margin-top:4px;flex-wrap:wrap;">
                <button type="button" id="btn-confirm-payment" class="ai-wf-btn ai-wf-btn--primary" style="flex:1;min-width:150px;">
                  <span class="material-symbols-outlined" style="font-size:19px;">check_circle</span> Confirm Payment
                </button>
                <button type="button" id="btn-reject-payment" class="ai-wf-btn ai-wf-btn--danger" style="padding:0 14px;">Not Confirmed</button>
              </div>
            </div>
          </div>
        ` : `
          <div class="ai-wf-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
              <div>
                <div style="font-size:11.5px;font-weight:800;text-transform:uppercase;color:var(--wa-info, #53bdeb);letter-spacing:0.04em;">Awaiting Bank Transfer</div>
                <div style="font-size:13px;color:var(--wa-text, #e9edef);margin-top:4px;">Check account: <strong>${escapeHtml(bankLine)}</strong></div>
              </div>
              <strong style="font-size:20px;color:var(--wa-accent, #00a884);">${formatCurrency(liveTotal)}</strong>
            </div>
            <button type="button" id="btn-counter-paid-confirm" class="ai-wf-btn ai-wf-btn--primary" style="width:100%;height:44px;font-size:14px;">
              <span class="material-symbols-outlined" style="font-size:20px;">check_circle</span> Confirm Payment Received (${formatCurrency(liveTotal)})
            </button>
          </div>
        `}

        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between;">
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" id="wf-resend-bill" class="ai-wf-btn ai-wf-btn--tonal" style="height:36px;padding:0 12px;font-size:12px;">
              <span class="material-symbols-outlined" style="font-size:16px;color:var(--wa-accent, #00a884);">send</span> Resend Bill
            </button>
            <button type="button" id="wf-copy-bill" class="ai-wf-btn ai-wf-btn--tonal" style="height:36px;padding:0 12px;font-size:12px;">Copy Bill</button>
            <button type="button" id="wf-go-edit-bill" class="ai-wf-btn ai-wf-btn--tonal" style="height:36px;padding:0 12px;font-size:12px;">Edit Fees</button>
          </div>
          <div style="display:flex;gap:8px;">
            ${!hasReceipt ? `<button type="button" id="btn-payment-unconfirmed" class="ai-wf-btn ai-wf-btn--danger" style="height:36px;padding:0 12px;font-size:12px;">Not Received</button>` : ''}
            <button type="button" id="wf-cancel-order" class="ai-wf-btn ai-wf-btn--danger" style="height:36px;padding:0 12px;font-size:12px;">Cancel Order</button>
          </div>
        </div>
      `;
    } else {
      stepContentHtml = `
        <div class="ai-wf-card" style="background:rgba(0,168,132,0.10);">
          <div style="display:flex;align-items:center;gap:10px;">
            <div style="width:38px;height:38px;border-radius:50%;background:rgba(0,168,132,0.18);color:var(--wa-accent, #00a884);display:flex;align-items:center;justify-content:center;flex-shrink:0;">
              <span class="material-symbols-outlined" style="font-size:22px;">check_circle</span>
            </div>
            <div>
              <div style="font-size:15px;font-weight:800;color:var(--wa-text, #e9edef);">${isDelivered ? 'Order Delivered' : 'Payment Confirmed'}</div>
              <div style="font-size:12.5px;color:var(--wa-text-2, #8696a0);">${delivery ? (isDelivered ? 'Completed and closed.' : 'Ready for rider dispatch & delivery.') : (isPickup ? 'Sent to kitchen & Active Dine-in Bills (Pickup).' : 'Sent to kitchen & Active Dine-in Bills.')}</div>
            </div>
          </div>
        </div>

        ${delivery && !isDelivered ? `
          <div class="ai-wf-card">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="font-size:12px;font-weight:800;text-transform:uppercase;color:var(--wa-text-2, #8696a0);">Rider Assignment</span>
              ${riderDetail && !editingRider ? `<button type="button" id="wf-toggle-edit-rider" style="background:none;border:none;color:var(--wa-info, #53bdeb);font-size:12px;font-weight:700;cursor:pointer;">Update Rider</button>` : ''}
            </div>
            ${riderDetail && !editingRider ? `
              <div style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--wa-text, #e9edef);font-weight:600;">
                <span class="material-symbols-outlined" style="color:var(--wa-accent, #00a884);font-size:18px;">two_wheeler</span>
                <span>${escapeHtml(riderDetail)}</span>
              </div>
            ` : `
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                <input id="ai-rider-name" class="ai-wf-input" type="text" placeholder="Rider name" />
                <input id="ai-rider-phone" class="ai-wf-input" type="tel" placeholder="Rider phone number" />
              </div>
              <button type="button" id="ai-rider-send" class="ai-wf-btn ai-wf-btn--tonal" style="align-self:flex-start;height:34px;padding:0 14px;font-size:12px;color:var(--wa-accent, #00a884);">
                <span class="material-symbols-outlined" style="font-size:17px;">two_wheeler</span> Send Rider Details to Customer
              </button>
            `}
          </div>
        ` : ''}

        <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:space-between;">
          <div style="display:flex;gap:8px;">
            <button type="button" id="wf-print-receipt" class="ai-wf-btn ai-wf-btn--tonal">
              <span class="material-symbols-outlined" style="font-size:18px;">receipt_long</span> Print Receipt
            </button>
            ${!isDelivered ? `<button type="button" id="wf-cancel-order" class="ai-wf-btn ai-wf-btn--danger">Cancel Order</button>` : ''}
          </div>
          ${!isDelivered ? (delivery
          ? `<button type="button" id="btn-mark-delivered" class="ai-wf-btn ai-wf-btn--primary" style="flex:1;min-width:160px;">
                <span class="material-symbols-outlined" style="font-size:18px;">task_alt</span> Mark as Delivered
              </button>`
          : `<button type="button" id="wf-mark-fulfilled" class="ai-wf-btn ai-wf-btn--primary" style="flex:1;min-width:160px;">
                <span class="material-symbols-outlined" style="font-size:18px;">task_alt</span> Mark Fulfilled
              </button>`
        ) : `<button type="button" id="wf-done-btn" class="ai-wf-btn ai-wf-btn--primary" style="min-width:120px;">Done</button>`}
        </div>
      `;
    }

    overlay.innerHTML = `
      <div class="ai-wf-dialog" role="dialog" aria-modal="true" aria-label="Order & Payment Workflow">
        <div class="ai-wf-header">
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong style="font-size:15px;color:var(--wa-accent, #00a884);">#${escapeHtml(orderId)}</strong>
              <span style="font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;background:var(--wa-surface-2, #2a3942);color:var(--wa-text, #e9edef);">${escapeHtml(typeLabel)}</span>
            </div>
            <div style="font-size:13px;font-weight:700;color:var(--wa-text, #e9edef);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(customerLabel)}</div>
          </div>
          <div style="display:flex;align-items:center;gap:12px;flex-shrink:0;">
            <div style="text-align:right;">
              <div style="font-size:10.5px;text-transform:uppercase;color:var(--wa-text-2, #8696a0);font-weight:700;">Total</div>
              <div style="font-size:18px;font-weight:800;color:var(--wa-text, #e9edef);font-variant-numeric:tabular-nums;">${formatCurrency(liveTotal)}</div>
            </div>
            <button type="button" id="wf-close-modal" style="width:34px;height:34px;border-radius:10px;border:none;background:var(--wa-surface-2, #2a3942);color:var(--wa-text-2, #8696a0);display:flex;align-items:center;justify-content:center;cursor:pointer;" title="Close">
              <span class="material-symbols-outlined" style="font-size:20px;">close</span>
            </button>
          </div>
        </div>

        <div class="ai-wf-steps">
          <button type="button" class="ai-wf-step-btn ${activeStep === 'bill' ? 'is-active' : (stage !== 'AWAITING_CHARGES' ? 'is-done' : '')}" data-step="bill" ${isPaid ? 'disabled' : ''}>
            <span>1. Bill &amp; Fees</span>
          </button>
          <button type="button" class="ai-wf-step-btn ${activeStep === 'payment' ? 'is-active' : (isPaid ? 'is-done' : '')}" data-step="payment">
            <span>2. Payment</span>
          </button>
          <button type="button" class="ai-wf-step-btn ${activeStep === 'dispatch' ? 'is-active' : (isDelivered ? 'is-done' : '')}" data-step="dispatch" ${!isPaid ? 'disabled' : ''}>
            <span>3. ${delivery ? 'Dispatch' : 'Fulfill'}</span>
          </button>
        </div>

        <div class="ai-wf-body">
          ${deliveryBlockHtml}
          ${stepContentHtml}
        </div>
      </div>
    `;

    overlay.querySelector('#wf-close-modal')?.addEventListener('click', closeModal);
    overlay.querySelector('#wf-done-btn')?.addEventListener('click', closeModal);
    overlay.querySelectorAll('.ai-wf-step-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        activeStep = btn.dataset.step;
        renderModal();
      });
    });

    overlay.querySelector('#wf-addr-edit')?.addEventListener('click', () => { editingAddress = true; renderModal(); });
    overlay.querySelector('#wf-addr-cancel')?.addEventListener('click', () => { editingAddress = false; renderModal(); });
    overlay.querySelector('#wf-addr-save')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const customerName = (overlay.querySelector('#ai-delivery-name-input')?.value || '').trim();
      const customerPhone = (overlay.querySelector('#ai-delivery-phone-input')?.value || '').trim();
      const addr = (overlay.querySelector('#ai-delivery-address-input')?.value || '').trim();
      const landmark = (overlay.querySelector('#ai-delivery-landmark-input')?.value || '').trim();
      const words = addr.split(/\s+/).filter(Boolean).length;
      if (words < 3 && !(/\d/.test(addr) && words >= 2)) {
        showToast('Enter delivery address (number and street name).', 'warning');
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        const res = await aiStore.updateDeliveryAddress(liveConvo.phone, addr, landmark, false, customerName, customerPhone);
        editingAddress = false;
        if (liveConvo.staged_order) {
          if (res?.table_label) liveConvo.staged_order.table_label = res.table_label;
          if (res?.delivery_address) liveConvo.staged_order.delivery_address = res.delivery_address;
        }
        showToast('Delivery details updated.', 'success');
        renderModal();
        loadConversations();
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to update delivery details', 'error');
        btn.disabled = false;
        btn.textContent = 'Save Details';
      }
    });

    overlay.querySelectorAll('.wf-qty-dec').forEach(btn => btn.addEventListener('click', () => {
      const i = Number(btn.dataset.idx);
      if (!draftItems[i]) return;
      if (draftItems[i].quantity > 1) draftItems[i].quantity--;
      else draftItems.splice(i, 1);
      renderModal();
    }));
    overlay.querySelectorAll('.wf-qty-inc').forEach(btn => btn.addEventListener('click', () => {
      const i = Number(btn.dataset.idx);
      if (draftItems[i]) { draftItems[i].quantity = (Number(draftItems[i].quantity) || 1) + 1; renderModal(); }
    }));
    overlay.querySelectorAll('.wf-item-del').forEach(btn => btn.addEventListener('click', () => {
      draftItems.splice(Number(btn.dataset.idx), 1);
      renderModal();
    }));

    const nameIn = overlay.querySelector('#input-add-item-name');
    const qtyIn = overlay.querySelector('#input-add-item-qty');
    const priceIn = overlay.querySelector('#input-add-item-price');
    const dropEl = overlay.querySelector('#item-autocomplete-dropdown');
    let pickedItemId = '';
    if (nameIn && dropEl) {
      if (typeof inventoryStore !== 'undefined' && inventoryStore.getAll && inventoryStore.getAll().length === 0) {
        inventoryStore.syncWithBackend?.().catch?.(() => { });
      }
      const getMenu = () => (typeof inventoryStore !== 'undefined' && inventoryStore.getAll)
        ? inventoryStore.getAll().filter(it => !it.isRawIngredient && Number(it.sellingPrice ?? it.selling_price ?? it.price ?? 0) > 0)
        : [];
      nameIn.addEventListener('input', () => {
        pickedItemId = '';
        const q = (nameIn.value || '').trim().toLowerCase();
        if (!q) { dropEl.style.display = 'none'; return; }
        const matches = getMenu().filter(it => String(it.name || '').toLowerCase().includes(q)).slice(0, 8);
        if (matches.length === 0) { dropEl.style.display = 'none'; return; }
        dropEl.innerHTML = matches.map((m, idx) => {
          const pr = Number(m.sellingPrice ?? m.selling_price ?? m.price ?? 0);
          return `<div class="wf-menu-opt" data-idx="${idx}" style="padding:8px 12px;cursor:pointer;display:flex;justify-content:space-between;font-size:12.5px;"><span>${escapeHtml(m.name)}</span><strong style="color:var(--wa-accent, #00a884);">${formatCurrency(pr)}</strong></div>`;
        }).join('');
        dropEl.style.display = 'block';
        dropEl.querySelectorAll('.wf-menu-opt').forEach((row, i) => {
          row.addEventListener('click', () => {
            const picked = matches[i];
            nameIn.value = picked.name;
            priceIn.value = String(Number(picked.sellingPrice ?? picked.selling_price ?? picked.price ?? 0));
            pickedItemId = picked.item_id || picked.id || '';
            dropEl.style.display = 'none';
          });
        });
      });
      const onDoc = (ev) => {
        if (!nameIn.contains(ev.target) && !dropEl.contains(ev.target)) dropEl.style.display = 'none';
      };
      document.addEventListener('click', onDoc);
      modalDocClickCleanup = () => document.removeEventListener('click', onDoc);
    }

    overlay.querySelector('#wf-add-item-btn')?.addEventListener('click', () => {
      const nm = (nameIn?.value || '').trim();
      const q = Math.max(1, parseInt(qtyIn?.value || '1', 10));
      const p = Number(priceIn?.value || 0);
      if (!nm || p <= 0) { showToast('Enter an item name and valid price', 'warning'); return; }
      const hit = draftItems.find(it => String(it.name || '').toLowerCase() === nm.toLowerCase());
      if (hit) hit.quantity += q;
      else draftItems.push({ item_id: pickedItemId || ('custom_' + Date.now()), name: nm, quantity: q, unit_price: p });
      renderModal();
    });

    overlay.querySelectorAll('.wf-preset-toggle').forEach(btn => {
      btn.addEventListener('click', () => {
        const cName = String(btn.dataset.name || '').trim();
        const existIdx = draftCharges.findIndex(ch => String(ch.name || '').toLowerCase() === cName.toLowerCase());
        if (existIdx >= 0) {
          draftCharges.splice(existIdx, 1);
          if (delivery && deliveryPreset && cName.toLowerCase() === String(deliveryPreset.name || '').toLowerCase()) {
            try { localStorage.setItem(`rms_ai_delivery_fee_removed_${orderId}`, '1'); } catch (_) { }
          }
        } else {
          draftCharges.push({
            id: btn.dataset.id || '',
            name: cName,
            type: btn.dataset.type || 'fixed',
            amount: Number(btn.dataset.amount || 0),
          });
        }
        renderModal();
      });
    });

    overlay.querySelector('#wf-add-charge-btn')?.addEventListener('click', () => {
      const cName = (overlay.querySelector('#wf-charge-name')?.value || '').trim();
      const cAmt = Number(overlay.querySelector('#wf-charge-amt')?.value || 0);
      if (!cName || cAmt <= 0) { showToast('Enter a valid fee name and amount', 'warning'); return; }
      draftCharges.push({ name: cName, type: 'fixed', amount: cAmt });
      renderModal();
    });

    overlay.querySelectorAll('.wf-charge-del').forEach(btn => btn.addEventListener('click', () => {
      draftCharges.splice(Number(btn.dataset.idx), 1);
      renderModal();
    }));

    overlay.querySelector('#wf-copy-bill')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(buildLocalBillText(liveConvo, activeCharges, items));
        showToast('Bill copied to clipboard!', 'info');
      } catch (_) {
        showToast('Could not access clipboard', 'warning');
      }
    });

    overlay.querySelector('#wf-cancel-order')?.addEventListener('click', () => {
      closeModal();
      cancelStagedOrActiveOrder(liveConvo, staged);
    });

    overlay.querySelector('#btn-send-final-bill')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Sending...';
      try {
        const res = await aiStore.addCharges(liveConvo.phone, draftCharges, { items: draftItems, orderId });
        if (res && res.delivered === false) {
          showToast(res.warning || 'Bill saved! WhatsApp is disconnected.', 'warning', 5000);
        } else {
          showToast('Bill sent to customer!', 'success');
        }
        liveConvo.order_stage = 'AWAITING_PAYMENT';
        if (!liveConvo.staged_order) liveConvo.staged_order = {};
        liveConvo.staged_order.total = res?.total || liveTotal;
        liveConvo.staged_order.items = JSON.parse(JSON.stringify(items));
        liveConvo.staged_order.extra_charges = JSON.parse(JSON.stringify(draftCharges));
        activeStep = 'payment';
        renderModal();
        loadConversations();
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to send bill', 'error');
        btn.disabled = false;
        btn.innerHTML = `<span class="material-symbols-outlined" style="font-size:18px;">send</span> Send Bill (${formatCurrency(liveTotal)})`;
      }
    });

    overlay.querySelector('#receipt-preview-thumb')?.addEventListener('click', () => {
      if (receiptUrl) openReceiptLightbox(receiptUrl);
    });
    overlay.querySelector('#wf-go-edit-bill')?.addEventListener('click', () => {
      activeStep = 'bill';
      renderModal();
    });
    overlay.querySelector('#wf-resend-bill')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Sending...';
      try {
        const res = await aiStore.resendBill(liveConvo.phone, orderId);
        showToast(res?.delivered === false ? (res.warning || 'WhatsApp disconnected.') : 'Bill resent to customer!', res?.delivered === false ? 'warning' : 'success');
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to resend bill', 'error');
      } finally {
        if (btn.isConnected) {
          btn.disabled = false;
          btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;color:var(--wa-accent, #00a884);">send</span> Resend Bill';
        }
      }
    });

    const runConfirmPayment = async (btn) => {
      btn.disabled = true;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Confirming...';
      try {
        await aiStore.confirmPayment(liveConvo.phone, 'WhatsApp Transfer', orderId);
        showToast(delivery ? 'Payment confirmed! Ready for dispatch.' : 'Payment confirmed! Sent to kitchen.', 'success');
        liveConvo.order_stage = 'CONFIRMED';
        if (liveConvo.staged_order) liveConvo.staged_order.status = 'PENDING';
        activeStep = 'dispatch';
        renderModal();
        loadConversations();
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to confirm payment', 'error');
        renderModal();
      }
    };
    overlay.querySelector('#btn-confirm-payment')?.addEventListener('click', (ev) => runConfirmPayment(ev.currentTarget));
    overlay.querySelector('#btn-counter-paid-confirm')?.addEventListener('click', (ev) => runConfirmPayment(ev.currentTarget));

    const runRejectPayment = async (btn) => {
      btn.disabled = true;
      btn.textContent = 'Sending...';
      try {
        await aiStore.rejectPayment(liveConvo.phone, orderId);
        showToast('Marked unconfirmed — customer asked to retry.', 'info');
        liveConvo.order_stage = 'AWAITING_PAYMENT';
        liveConvo.receipt_url = '';
        renderModal();
        loadConversations();
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to notify customer', 'error');
        renderModal();
      }
    };
    overlay.querySelector('#btn-reject-payment')?.addEventListener('click', (ev) => runRejectPayment(ev.currentTarget));
    overlay.querySelector('#btn-payment-unconfirmed')?.addEventListener('click', (ev) => runRejectPayment(ev.currentTarget));

    overlay.querySelector('#wf-toggle-edit-rider')?.addEventListener('click', () => {
      editingRider = true;
      renderModal();
    });
    overlay.querySelector('#ai-rider-send')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const rName = (overlay.querySelector('#ai-rider-name')?.value || '').trim();
      const rPhone = (overlay.querySelector('#ai-rider-phone')?.value || '').trim();
      if (!rName) { showToast("Enter the rider's name.", 'warning'); return; }
      if (rPhone.replace(/\D/g, '').length < 7) { showToast("Enter a valid rider phone number.", 'warning'); return; }
      btn.disabled = true;
      btn.textContent = 'Sending...';
      try {
        const res = await aiStore.sendRiderDetails(liveConvo.phone, rName, rPhone);
        showToast(res?.delivered === false ? (res.warning || 'Rider saved; WhatsApp disconnected.') : 'Rider details sent to customer!', res?.delivered === false ? 'warning' : 'success');
        if (!liveConvo.staged_order) liveConvo.staged_order = {};
        liveConvo.staged_order.server_notes = `Rider: ${rName} (${rPhone})`;
        editingRider = false;
        renderModal();
        loadConversations();
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to send rider details', 'error');
        btn.disabled = false;
        btn.textContent = 'Send Rider Details to Customer';
      }
    });

    overlay.querySelector('#wf-print-receipt')?.addEventListener('click', (ev) => {
      handleAiReceiptPrint(liveConvo, staged, ev.currentTarget);
    });

    overlay.querySelector('#btn-mark-delivered')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Closing...';
      try {
        await aiStore.markDelivered(liveConvo.phone);
        showToast('Order marked as delivered!', 'success');
        closeModal();
        loadConversations();
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to mark delivered', 'error');
        renderModal();
      }
    });

    overlay.querySelector('#wf-mark-fulfilled')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      btn.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Closing...';
      try {
        await fulfillOrder(orderId);
        showToast(`Order #${orderId} marked fulfilled!`, 'success');
        closeModal();
        loadConversations();
        if (currentPhone === liveConvo.phone) loadConversation(liveConvo.phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to mark fulfilled', 'error');
        renderModal();
      }
    });
  };

  renderModal();
}

function openAiPaymentConfirmedModal(convo, staged = {}) {
  if (!convo?.phone || !currentPhone || convo.phone !== currentPhone) return;
  const merged = { ...convo, order_stage: 'CONFIRMED', staged_order: { ...(convo.staged_order || {}), ...(staged || {}) } };
  openOrderWorkflowModal(merged, 'dispatch');
}

// Expose to window so inline onclick="openReceiptLightbox(...)" attributes work
window.openReceiptLightbox = openReceiptLightbox;

/* ── WhatsApp Reply Tagging, Swipe, Reactions, Context Actions & Call Modals ── */

function getConversationSenderLabel(convo, m) {
  if (m?.is_from_me) return 'You';
  if (convo) {
    const ident = conversationIdentity(convo);
    if (ident.hasName) return ident.name;
    if (ident.number) return ident.number;
  }
  return 'Customer';
}

function setReplyPreview(msg) {
  if (!msg || !msg.id) return;
  const convo = (cachedConvos || []).find(c => c.phone === currentPhone);
  const sender = getConversationSenderLabel(convo, msg);
  let text = String(msg.text || '').trim();
  if (!text && msg.media_url) text = '[Media]';
  if (text.length > 140) text = text.slice(0, 140) + '...';
  waPendingReply = { id: String(msg.id), text: text || '[Message]', sender };

  const bar = document.getElementById('ai-reply-preview-bar');
  const sEl = document.getElementById('ai-reply-preview-sender');
  const tEl = document.getElementById('ai-reply-preview-text');
  const qTakeBtn = document.getElementById('btn-reply-takeover-now');
  if (sEl) sEl.textContent = sender;
  if (tEl) tEl.textContent = waPendingReply.text;
  if (qTakeBtn) {
    qTakeBtn.style.display = (convo && convo.handling_state === 'AI_HANDLING') ? 'inline-flex' : 'none';
  }
  if (bar) bar.style.display = 'flex';
  const input = document.getElementById('ai-message-input');
  if (input && (!convo || convo.handling_state !== 'AI_HANDLING')) {
    input.focus();
  }
}

function clearReplyPreview() {
  waPendingReply = null;
  const bar = document.getElementById('ai-reply-preview-bar');
  if (bar) bar.style.display = 'none';
}

function renderPinnedBanner(listEl, phone, msgs) {
  const banner = document.getElementById('ai-pinned-banner');
  const titleEl = document.getElementById('ai-pinned-title');
  const textEl = document.getElementById('ai-pinned-text');
  const unpinBtn = document.getElementById('btn-unpin-banner');
  if (!banner) return;

  const pinned = (msgs || []).filter(m => m.is_pinned && !m.deleted_for_everyone);
  if (pinned.length === 0) {
    banner.style.display = 'none';
    return;
  }
  const latest = pinned[pinned.length - 1];
  if (titleEl) titleEl.textContent = pinned.length > 1 ? `Pinned Messages (${pinned.length})` : 'Pinned Message';
  if (textEl) textEl.textContent = String(latest.text || (latest.media_url ? '[Media attachment]' : '[Message]')).trim();
  banner.style.display = 'flex';
  banner.onclick = (e) => {
    if (e.target && e.target.closest && e.target.closest('#btn-unpin-banner')) return;
    scrollToAndHighlightMessage(listEl || document.getElementById('ai-message-list'), String(latest.id));
  };
  if (unpinBtn) {
    unpinBtn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await aiStore.pinMessage(phone, latest.id, false);
        showToast('Message unpinned', 'info');
        loadConversation(phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to unpin message', 'error');
      }
    };
  }
}

function scrollToAndHighlightMessage(listEl, targetMsgId) {
  if (!listEl || !targetMsgId) return;
  const wraps = Array.from(listEl.querySelectorAll('.ai-msg-wrap'));
  const target = wraps.find(el => el.dataset.msgId === String(targetMsgId));
  if (!target) {
    showToast('Original message is not in current view', 'info');
    return;
  }
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const b = target.querySelector('.ai-bubble');
  if (b) {
    b.classList.remove('ai-bubble--jump-flash');
    void b.offsetWidth;
    b.classList.add('ai-bubble--jump-flash');
    setTimeout(() => b.classList.remove('ai-bubble--jump-flash'), 1600);
  }
}

function enterMultiSelectMode(initialId = '') {
  waMultiSelectMode = true;
  waSelectedMsgIds.clear();
  if (initialId) waSelectedMsgIds.add(String(initialId));
  const bar = document.getElementById('ai-multiselect-bar');
  if (bar) bar.style.display = 'flex';
  updateMultiSelectCounter();
  renderCachedTranscript({ preserveScroll: true });
}

function exitMultiSelectMode() {
  waMultiSelectMode = false;
  waSelectedMsgIds.clear();
  const bar = document.getElementById('ai-multiselect-bar');
  if (bar) bar.style.display = 'none';
  if (currentPhone) renderCachedTranscript({ preserveScroll: true });
}

function updateMultiSelectCounter() {
  const el = document.getElementById('ai-multiselect-count');
  if (el) el.textContent = `${waSelectedMsgIds.size} selected`;
}

function closeMessageContextOverlay() {
  const existing = document.getElementById('wa-msg-context-overlay');
  if (existing) existing.remove();
  waContextOverlayOpen = false;
}

function openMessageContextMenu(phone, msg, bubbleEl, anchorRect) {
  if (!msg || !msg.id) return;
  closeMessageContextOverlay();
  waContextOverlayOpen = true;

  const isCompact = window.innerWidth <= 900 || window.innerHeight < 680;
  const canEdit = !!(msg.is_from_me && !msg.deleted_for_everyone && !msg.media_url && String(msg.text || '').trim() !== '');
  const canReplyOrReact = !msg.deleted_for_everyone;
  const quickEmojis = ['👍', '❤️', '😂', '😮', '😢', '🙏', '😊'];
  const extraEmojis = ['🔥', '👏', '🎉', '💯', '👌', '😍', '🤝', '🍽️', '🥤', '🍲', '✅', '❓'];

  const overlay = document.createElement('div');
  overlay.id = 'wa-msg-context-overlay';
  overlay.className = 'wa-msg-context-overlay';
  overlay.innerHTML = `
    <div class="wa-msg-context-stack" id="wa-msg-context-stack">
      ${canReplyOrReact ? `
        <div class="wa-reaction-bar" id="wa-reaction-bar">
          ${quickEmojis.map(em => `<button type="button" class="wa-react-emoji-btn" data-emoji="${em}">${em}</button>`).join('')}
          <button type="button" class="wa-react-more-btn" id="wa-react-more-btn" title="More reactions">+</button>
        </div>
        <div class="wa-reaction-extra" id="wa-reaction-extra" style="display:none;">
          ${extraEmojis.map(em => `<button type="button" class="wa-react-emoji-btn" data-emoji="${em}">${em}</button>`).join('')}
        </div>
      ` : ''}
      <div class="wa-context-bubble-preview">${escapeHtml(String(msg.text || (msg.media_url ? '[Media attachment]' : '[Message]')).slice(0, 180))}</div>
      <div class="wa-context-menu-card" id="wa-context-menu-card"></div>
    </div>
  `;
  document.body.appendChild(overlay);

  const dismiss = () => closeMessageContextOverlay();
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) dismiss();
  });

  // Reaction emoji click handler
  overlay.querySelectorAll('.wa-react-emoji-btn').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const emoji = btn.dataset.emoji;
      dismiss();
      try {
        await aiStore.reactMessage(phone, msg.id, emoji);
        loadConversation(phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to send reaction', 'error');
      }
    });
  });

  overlay.querySelector('#wa-react-more-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const extraEl = overlay.querySelector('#wa-reaction-extra');
    if (extraEl) extraEl.style.display = extraEl.style.display === 'none' ? 'flex' : 'none';
  });

  const actionReply = {
    id: 'reply', icon: 'reply', label: 'Reply',
    run: () => { dismiss(); setReplyPreview(msg); }
  };
  const actionForward = {
    id: 'forward', icon: 'forward', label: 'Forward',
    run: () => { dismiss(); openForwardMessagesModal(phone, [String(msg.id)]); }
  };
  const actionCopy = {
    id: 'copy', icon: 'content_copy', label: 'Copy',
    run: async () => {
      dismiss();
      const txt = String(msg.text || '').trim();
      if (!txt) { showToast('No text to copy', 'info'); return; }
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Copied to clipboard', 'success');
      } catch (_) {
        showToast('Copy not permitted by browser', 'info');
      }
    }
  };
  const actionEdit = {
    id: 'edit', icon: 'edit', label: 'Edit',
    run: () => { dismiss(); openEditMessageModal(phone, msg); }
  };
  const actionPin = {
    id: 'pin', icon: 'push_pin', label: msg.is_pinned ? 'Unpin' : 'Pin',
    run: async () => {
      dismiss();
      try {
        await aiStore.pinMessage(phone, msg.id);
        showToast(msg.is_pinned ? 'Message unpinned' : 'Message pinned', 'success');
        loadConversation(phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to update pin', 'error');
      }
    }
  };
  const actionInfo = {
    id: 'info', icon: 'info', label: 'Info',
    run: () => { dismiss(); openMessageInfoModal(phone, msg); }
  };
  const actionStar = {
    id: 'star', icon: msg.is_starred ? 'star_border' : 'star', label: msg.is_starred ? 'Unstar' : 'Star',
    run: async () => {
      dismiss();
      try {
        await aiStore.starMessage(phone, msg.id);
        showToast(msg.is_starred ? 'Star removed' : 'Message starred', 'success');
        loadConversation(phone, true);
      } catch (err) {
        showToast(err?.message || 'Failed to update star', 'error');
      }
    }
  };
  const actionSelect = {
    id: 'select', icon: 'check_box', label: 'Select',
    run: () => { dismiss(); enterMultiSelectMode(String(msg.id)); }
  };
  const actionDelete = {
    id: 'delete', icon: 'delete', label: 'Delete', danger: true,
    run: () => { dismiss(); openDeleteScopeModal(phone, msg); }
  };

  let currentPage = 1;
  const menuCard = overlay.querySelector('#wa-context-menu-card');

  const renderMenuItems = () => {
    let items = [];
    if (isCompact) {
      if (currentPage === 1) {
        if (canReplyOrReact) items.push(actionReply, actionForward);
        if (!msg.deleted_for_everyone) items.push(actionCopy);
        if (canEdit) items.push(actionEdit);
        items.push(actionDelete);
        items.push({ id: 'more', icon: 'more_horiz', label: 'More...', isMore: true });
      } else {
        if (!msg.deleted_for_everyone) items.push(actionPin, actionInfo, actionStar, actionSelect);
        else items.push(actionInfo);
        items.push(actionDelete);
        items.push({ id: 'more', icon: 'more_horiz', label: 'More...', isMore: true });
      }
    } else {
      // Wide tablet/desktop displays all actions at once cleanly without pagination
      items.push(actionInfo);
      if (canReplyOrReact) items.push(actionReply, actionCopy, actionForward);
      else if (!msg.deleted_for_everyone) items.push(actionCopy);
      if (canEdit) items.push(actionEdit);
      if (!msg.deleted_for_everyone) items.push(actionPin, actionStar, actionSelect);
      items.push(actionDelete);
    }

    menuCard.innerHTML = items.map((it) => `
      ${it.danger ? '<div class="wa-context-divider"></div>' : ''}
      ${it.isMore ? '<div class="wa-context-divider"></div>' : ''}
      <button type="button" class="wa-context-menu-item${it.danger ? ' wa-context-menu-item--danger' : ''}" data-action="${it.id}">
        <span class="material-symbols-outlined" style="font-size:19px;">${it.icon}</span>
        <span>${it.label}</span>
      </button>
    `).join('');

    menuCard.querySelectorAll('.wa-context-menu-item').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const aid = btn.dataset.action;
        if (aid === 'more') {
          currentPage = currentPage === 1 ? 2 : 1;
          renderMenuItems();
          return;
        }
        const found = items.find(x => x.id === aid);
        if (found && found.run) found.run();
      });
    });
  };
  renderMenuItems();

  // Position stack horizontally near bubble on desktop while centering cleanly on compact phones
  const stack = overlay.querySelector('#wa-msg-context-stack');
  if (stack && anchorRect && !isCompact) {
    stack.style.maxWidth = '310px';
    const alignRight = !!msg.is_from_me;
    if (alignRight) {
      stack.style.marginLeft = 'auto';
      stack.style.marginRight = `${Math.max(16, window.innerWidth - anchorRect.right)}px`;
    } else {
      stack.style.marginLeft = `${Math.max(16, Math.min(anchorRect.left, window.innerWidth - 330))}px`;
    }
  }
}

function openDeleteScopeModal(phone, msg) {
  document.getElementById('wa-delete-scope-modal')?.remove();
  const canEveryone = !!(msg?.is_from_me && !msg?.deleted_for_everyone);
  const modal = document.createElement('div');
  modal.id = 'wa-delete-scope-modal';
  modal.className = 'modal-overlay';
  modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.68); backdrop-filter:blur(4px); z-index:99999; display:flex; align-items:center; justify-content:center; padding:16px;';
  modal.innerHTML = `
    <div style="width:min(360px, 94vw); background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:16px; padding:20px; display:flex; flex-direction:column; gap:12px; color:var(--wa-text, #e9edef); box-shadow:0 16px 48px rgba(0,0,0,0.55);">
      <h3 style="margin:0; font-size:16px; font-weight:800;">Delete message?</h3>
      <p style="margin:0; font-size:12.5px; color:var(--wa-text-2, #8696a0); line-height:1.45;">
        ${canEveryone
      ? 'Choose whether to remove this message from this POS screen only or retract it for everyone on WhatsApp.'
      : 'This removes the message from this POS transcript only; it stays on the customer\'s phone.'}
      </p>
      <div style="display:flex; flex-direction:column; gap:8px; margin-top:4px;">
        ${canEveryone ? `<button type="button" id="wa-del-everyone" style="height:40px; border-radius:10px; border:none; background:#ef4444; color:#fff; font-weight:800; font-size:13px; cursor:pointer;">Delete for everyone</button>` : ''}
        <button type="button" id="wa-del-me" style="height:40px; border-radius:10px; border:1px solid var(--wa-border, #3b4a54); background:var(--wa-surface-2, #2a3942); color:var(--wa-text, #e9edef); font-weight:700; font-size:13px; cursor:pointer;">Delete for me</button>
        <button type="button" id="wa-del-cancel" style="height:36px; border-radius:10px; border:none; background:transparent; color:var(--wa-text-2, #8696a0); font-weight:700; font-size:13px; cursor:pointer;">Cancel</button>
      </div>
    </div>
  `;
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  document.body.appendChild(modal);

  modal.querySelector('#wa-del-cancel')?.addEventListener('click', () => modal.remove());
  modal.querySelector('#wa-del-me')?.addEventListener('click', async () => {
    modal.remove();
    try {
      await aiStore.deleteMessage(phone, msg.id, 'me');
      showToast('Deleted for you from POS transcript', 'success');
      loadConversations(true);
      loadConversation(phone, true);
    } catch (err) {
      showToast(err?.message || 'Could not delete message', 'error');
    }
  });
  modal.querySelector('#wa-del-everyone')?.addEventListener('click', async () => {
    modal.remove();
    try {
      await aiStore.deleteMessage(phone, msg.id, 'everyone');
      showToast('Message deleted for everyone', 'success');
      loadConversations(true);
      loadConversation(phone, true);
    } catch (err) {
      showToast(err?.message || 'Delete for everyone failed', 'error');
    }
  });
}

function openEditMessageModal(phone, msg) {
  document.getElementById('wa-edit-msg-modal')?.remove();
  const modal = document.createElement('div');
  modal.id = 'wa-edit-msg-modal';
  modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.68); backdrop-filter:blur(4px); z-index:99999; display:flex; align-items:center; justify-content:center; padding:16px;';
  modal.innerHTML = `
    <div style="width:min(420px, 95vw); background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:16px; padding:20px; display:flex; flex-direction:column; gap:12px; color:var(--wa-text, #e9edef);">
      <h3 style="margin:0; font-size:16px; font-weight:800;">Edit Message</h3>
      <textarea id="wa-edit-msg-input" rows="4" style="width:100%; box-sizing:border-box; border-radius:10px; border:1px solid var(--wa-border, #3b4a54); background:var(--wa-bg, #111b21); color:var(--wa-text, #e9edef); padding:10px 12px; font-size:14px; font-family:inherit; resize:vertical;">${escapeHtml(String(msg.text || ''))}</textarea>
      <div style="display:flex; justify-content:flex-end; gap:8px;">
        <button type="button" id="wa-edit-cancel" style="height:36px; padding:0 14px; border-radius:8px; border:1px solid var(--wa-border, #3b4a54); background:transparent; color:var(--wa-text, #e9edef); font-weight:700; cursor:pointer;">Cancel</button>
        <button type="button" id="wa-edit-save" style="height:36px; padding:0 16px; border-radius:8px; border:none; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); font-weight:800; cursor:pointer;">Save Edit</button>
      </div>
    </div>
  `;
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  document.body.appendChild(modal);
  const input = modal.querySelector('#wa-edit-msg-input');
  input?.focus();
  modal.querySelector('#wa-edit-cancel')?.addEventListener('click', () => modal.remove());
  modal.querySelector('#wa-edit-save')?.addEventListener('click', async () => {
    const nextText = (input?.value || '').trim();
    if (!nextText) return;
    modal.remove();
    try {
      await aiStore.editMessage(phone, msg.id, nextText);
      showToast('Message edited', 'success');
      loadConversations(true);
      loadConversation(phone, true);
    } catch (err) {
      showToast(err?.message || 'Failed to edit message', 'error');
    }
  });
}

function openMessageInfoModal(phone, msg) {
  document.getElementById('wa-msg-info-modal')?.remove();
  const convo = (cachedConvos || []).find(c => c.phone === phone);
  const roleLabel = msg.source_role === 'staff' ? 'Staff Reply'
    : msg.source_role === 'phone' ? 'Sent from Linked Phone'
      : msg.source_role === 'system' ? 'System / Call Alert'
        : msg.is_from_me ? 'UJ AI Assistant'
          : getConversationSenderLabel(convo, msg);
  const sentAt = msg.timestamp ? new Date(msg.timestamp * 1000).toLocaleString() : 'Unknown';
  const modal = document.createElement('div');
  modal.id = 'wa-msg-info-modal';
  modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.68); backdrop-filter:blur(4px); z-index:99999; display:flex; align-items:center; justify-content:center; padding:16px;';
  modal.innerHTML = `
    <div style="width:min(380px, 94vw); background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:16px; padding:20px; display:flex; flex-direction:column; gap:10px; color:var(--wa-text, #e9edef);">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h3 style="margin:0; font-size:16px; font-weight:800;">Message Info</h3>
        <button type="button" id="wa-info-close" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; font-size:18px;">✕</button>
      </div>
      <div style="background:var(--wa-bg, #111b21); border-radius:10px; padding:10px 12px; font-size:13px; color:var(--wa-text-2, #8696a0); max-height:120px; overflow-y:auto;">${escapeHtml(String(msg.text || '[Media]'))}</div>
      <div style="display:flex; flex-direction:column; gap:6px; font-size:12.5px;">
        <div style="display:flex; justify-content:space-between;"><span style="color:var(--wa-text-2, #8696a0);">Origin:</span><strong>${escapeHtml(roleLabel)}</strong></div>
        <div style="display:flex; justify-content:space-between;"><span style="color:var(--wa-text-2, #8696a0);">Time:</span><strong>${escapeHtml(sentAt)}</strong></div>
        <div style="display:flex; justify-content:space-between;"><span style="color:var(--wa-text-2, #8696a0);">Flags:</span><strong>${[msg.is_pinned ? 'Pinned' : '', msg.is_starred ? 'Starred' : '', msg.is_edited ? 'Edited' : ''].filter(Boolean).join(', ') || 'None'}</strong></div>
      </div>
    </div>
  `;
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  document.body.appendChild(modal);
  modal.querySelector('#wa-info-close')?.addEventListener('click', () => modal.remove());
}

function openForwardMessagesModal(sourcePhone, msgIds) {
  document.getElementById('wa-forward-modal')?.remove();
  const candidates = (cachedConvos || []).filter(c => c.phone);
  const selectedTargets = new Set();

  const modal = document.createElement('div');
  modal.id = 'wa-forward-modal';
  modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.68); backdrop-filter:blur(4px); z-index:99999; display:flex; align-items:center; justify-content:center; padding:16px;';
  modal.innerHTML = `
    <div style="width:min(420px, 95vw); max-height:85vh; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:16px; padding:18px; display:flex; flex-direction:column; gap:12px; color:var(--wa-text, #e9edef);">
      <div style="display:flex; justify-content:space-between; align-items:center;">
        <h3 style="margin:0; font-size:16px; font-weight:800;">Forward ${msgIds.length} message${msgIds.length > 1 ? 's' : ''}</h3>
        <button type="button" id="wa-fwd-close" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; font-size:18px;">✕</button>
      </div>
      <input type="text" id="wa-fwd-search" placeholder="Search customers..." style="height:36px; border-radius:8px; border:1px solid var(--wa-border, #3b4a54); background:var(--wa-bg, #111b21); color:var(--wa-text, #e9edef); padding:0 12px; font-size:13px;" />
      <div id="wa-fwd-list" style="flex:1; min-height:140px; max-height:320px; overflow-y:auto; display:flex; flex-direction:column; gap:4px;"></div>
      <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
        <span id="wa-fwd-count" style="font-size:12px; color:var(--wa-text-2, #8696a0);">0 chats selected</span>
        <button type="button" id="wa-fwd-send" disabled style="height:38px; padding:0 18px; border-radius:10px; border:none; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); font-weight:800; cursor:pointer; opacity:0.5;">Send</button>
      </div>
    </div>
  `;
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  document.body.appendChild(modal);

  const list = modal.querySelector('#wa-fwd-list');
  const sendBtn = modal.querySelector('#wa-fwd-send');
  const countEl = modal.querySelector('#wa-fwd-count');

  const paintList = (filterText = '') => {
    const q = filterText.trim().toLowerCase();
    const filtered = candidates.filter(c => {
      const id = conversationIdentity(c);
      return !q || id.title.toLowerCase().includes(q) || String(c.phone || '').includes(q);
    });
    list.innerHTML = filtered.map(c => {
      const id = conversationIdentity(c);
      const checked = selectedTargets.has(c.phone);
      return `
        <label style="display:flex; align-items:center; gap:10px; padding:8px 10px; border-radius:8px; cursor:pointer; background:${checked ? 'rgba(0,168,132,0.14)' : 'transparent'};">
          <input type="checkbox" class="wa-fwd-chk" value="${escapeHtml(c.phone)}" ${checked ? 'checked' : ''} style="width:17px; height:17px; accent-color:var(--wa-accent, #00a884);" />
          <div style="min-width:0; flex:1;">
            <div style="font-size:13px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(id.title)}</div>
            ${id.number ? `<div style="font-size:11px; color:var(--wa-text-2, #8696a0);">${escapeHtml(id.number)}</div>` : ''}
          </div>
        </label>
      `;
    }).join('') || '<div style="padding:20px; text-align:center; color:var(--wa-text-2, #8696a0); font-size:12px;">No matching chats</div>';

    list.querySelectorAll('.wa-fwd-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        if (chk.checked) selectedTargets.add(chk.value);
        else selectedTargets.delete(chk.value);
        if (countEl) countEl.textContent = `${selectedTargets.size} chat${selectedTargets.size === 1 ? '' : 's'} selected`;
        if (sendBtn) {
          sendBtn.disabled = selectedTargets.size === 0;
          sendBtn.style.opacity = selectedTargets.size > 0 ? '1' : '0.5';
        }
      });
    });
  };
  paintList('');

  modal.querySelector('#wa-fwd-search')?.addEventListener('input', (e) => paintList(e.target.value));
  modal.querySelector('#wa-fwd-close')?.addEventListener('click', () => modal.remove());
  sendBtn?.addEventListener('click', async () => {
    if (selectedTargets.size === 0) return;
    sendBtn.disabled = true;
    sendBtn.textContent = 'Forwarding...';
    try {
      await aiStore.forwardMessages(sourcePhone, msgIds, Array.from(selectedTargets));
      modal.remove();
      exitMultiSelectMode();
      showToast(`Forwarded to ${selectedTargets.size} chat${selectedTargets.size > 1 ? 's' : ''}`, 'success');
      loadConversations(true);
    } catch (err) {
      showToast(err?.message || 'Forward failed', 'error');
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send';
    }
  });
}

function routeToWhatsAppCall(isVideo = false) {
  const convo = (cachedConvos || []).find(c => c.phone === currentPhone);
  if (!convo) return;
  const ident = conversationIdentity(convo);
  const rawDigits = String(ident.number || convo.real_phone || '').replace(/[^\d]/g, '');

  if (!rawDigits) {
    openWaCallHandoffModal(isVideo);
    return;
  }

  const nativeBridge = typeof window !== 'undefined' ? window.RMSNativeBridge : null;
  if (nativeBridge && typeof nativeBridge.openWhatsApp === 'function') {
    try {
      const res = nativeBridge.openWhatsApp(rawDigits, !!isVideo);
      if (res === 'ok_call' || res === 'ok') {
        showToast(
          isVideo
            ? 'Opening main WhatsApp for video call...'
            : 'Opening main WhatsApp for voice call...',
          'info'
        );
        return;
      }
      if (res === 'missing_whatsapp') {
        showToast('Main WhatsApp is not installed on this device', 'warning');
      }
    } catch (err) {
      console.warn('Native WhatsApp call routing failed:', err);
    }
  }

  openWaCallHandoffModal(isVideo);
}

function openWaCallHandoffModal(isVideo = false) {
  document.getElementById('wa-call-handoff-modal')?.remove();
  const convo = (cachedConvos || []).find(c => c.phone === currentPhone);
  if (!convo) return;
  const ident = conversationIdentity(convo);
  const rawDigits = String(ident.number || convo.real_phone || '').replace(/[^\d]/g, '');
  const telUri = rawDigits ? `tel:+${rawDigits}` : '';
  const waWebUrl = rawDigits ? `https://wa.me/${rawDigits}` : '';
  const waAppUrl = rawDigits ? `whatsapp://send?phone=${rawDigits}` : '';

  const modal = document.createElement('div');
  modal.id = 'wa-call-handoff-modal';
  modal.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.68); backdrop-filter:blur(4px); z-index:99999; display:flex; align-items:center; justify-content:center; padding:16px;';
  modal.innerHTML = `
    <div style="zoom:var(--ui-font-scale, 1); width:min(380px, 94vw); background:var(--wa-surface, #202c33); border:1px solid var(--wa-border, #3b4a54); border-radius:16px; padding:22px; display:flex; flex-direction:column; gap:14px; color:var(--wa-text, #e9edef); box-shadow:0 16px 48px rgba(0,0,0,0.55);">
      <div style="display:flex; align-items:center; gap:12px;">
        <div style="width:44px; height:44px; border-radius:50%; background:rgba(0,168,132,0.18); color:var(--wa-accent, #00a884); display:flex; align-items:center; justify-content:center; flex-shrink:0;">
          <span class="material-symbols-outlined">${isVideo ? 'videocam' : 'call'}</span>
        </div>
        <div style="min-width:0; flex:1;">
          <h3 style="margin:0; font-size:16px; font-weight:800;">${isVideo ? 'WhatsApp Video Call' : 'Call Customer'}</h3>
          <div style="font-size:12.5px; color:var(--wa-text-2, #8696a0); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(ident.title)}</div>
        </div>
        <button type="button" id="wa-call-modal-close" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; font-size:18px;">✕</button>
      </div>

      ${rawDigits ? `
        <div style="display:flex; flex-direction:column; gap:8px;">
          <a href="${telUri}" style="display:flex; align-items:center; justify-content:center; gap:8px; height:42px; border-radius:10px; background:var(--wa-accent, #00a884); color:var(--wa-on-accent, #111b21); font-weight:800; font-size:13.5px; text-decoration:none;">
            <span class="material-symbols-outlined" style="font-size:19px;">phone_forwarded</span> Direct Phone Call (+${rawDigits})
          </a>
          <a href="${waAppUrl}" target="_blank" rel="noopener" id="wa-handoff-app-link" style="display:flex; align-items:center; justify-content:center; gap:8px; height:42px; border-radius:10px; background:#25d366; color:#052e16; font-weight:800; font-size:13.5px; text-decoration:none;">
            <span class="material-symbols-outlined" style="font-size:19px;">${isVideo ? 'videocam' : 'call'}</span> ${isVideo ? 'Open WhatsApp for Video Call' : 'Open WhatsApp for Voice Call'}
          </a>
          <button type="button" id="wa-handoff-copy-num" style="height:36px; border-radius:10px; border:1px solid var(--wa-border, #3b4a54); background:var(--wa-bg, #111b21); color:var(--wa-text, #e9edef); font-weight:700; font-size:12.5px; cursor:pointer;">Copy Phone Number</button>
        </div>
      ` : `
        <div style="padding:12px; border-radius:10px; background:rgba(245,158,11,0.12); border:1px solid rgba(245,158,11,0.35); font-size:12.5px; line-height:1.45;">
          WhatsApp has not shared this customer's real phone number yet for privacy (@lid account). Ask the customer to drop their phone number in chat if you need to call them.
        </div>
      `}
    </div>
  `;
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.remove(); });
  document.body.appendChild(modal);
  modal.querySelector('#wa-call-modal-close')?.addEventListener('click', () => modal.remove());
  modal.querySelector('#wa-handoff-copy-num')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText('+' + rawDigits);
      showToast('Phone number copied', 'success');
    } catch (_) { }
  });
  modal.querySelector('#wa-handoff-app-link')?.addEventListener('click', (e) => {
    const bridge = typeof window !== 'undefined' ? window.RMSNativeBridge : null;
    if (bridge && typeof bridge.openWhatsApp === 'function') {
      e.preventDefault();
      const res = bridge.openWhatsApp(rawDigits, !!isVideo);
      if (res === 'ok' || res === 'ok_call') {
        modal.remove();
        return;
      }
    }
    // Web browser fallback if whatsapp:// protocol handler isn't registered on desktop
    setTimeout(() => {
      if (document.hasFocus() && waWebUrl) window.open(waWebUrl, '_blank', 'noopener');
    }, 600);
  });
}

function openWaDisconnectConfirmModal(phone) {
  document.getElementById('wa-disconnect-confirm-modal')?.remove();
  const cleanPhone = String(phone || '').replace(/@.*$/, '').trim();
  const displayPhone = cleanPhone
    ? (cleanPhone.startsWith('+') ? cleanPhone : (/^\d+$/.test(cleanPhone) ? `+${cleanPhone}` : cleanPhone))
    : 'the current number';

  return new Promise((resolve) => {
    let settled = false;
    const modal = document.createElement('div');
    modal.id = 'wa-disconnect-confirm-modal';
    modal.className = 'wa-disconnect-overlay';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'wa-disconnect-title');

    modal.innerHTML = `
      <div class="wa-disconnect-card">
        <div style="display:flex; align-items:flex-start; gap:12px;">
          <div style="width:44px; height:44px; border-radius:50%; background:var(--wa-danger-bg, #2a1f24); border:1px solid var(--wa-danger-border, #7f1d1d); color:var(--wa-danger, #ef4444); display:flex; align-items:center; justify-content:center; flex-shrink:0;">
            <span class="material-symbols-outlined">link_off</span>
          </div>
          <div style="min-width:0; flex:1;">
            <h3 id="wa-disconnect-title" style="margin:0; font-size:17px; font-weight:700; color:var(--wa-text, #e9edef); line-height:1.25;">Disconnect WhatsApp?</h3>
            <div style="display:inline-flex; align-items:center; gap:5px; margin-top:6px; padding:3px 10px; border-radius:999px; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border-soft, #2a3942); font-size:12px; font-weight:700; color:var(--wa-accent, #00a884); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
              <span class="material-symbols-outlined" style="font-size:14px;">call</span>
              <span>${escapeHtml(displayPhone)}</span>
            </div>
          </div>
          <button type="button" id="wa-disconnect-close" aria-label="Close dialog" style="background:none; border:none; color:var(--wa-text-2, #8696a0); cursor:pointer; font-size:18px; line-height:1; padding:4px; border-radius:8px; flex-shrink:0;">✕</button>
        </div>

        <p style="margin:0; font-size:13.5px; line-height:1.5; color:var(--wa-text-2, #8696a0);">
          The AI assistant will stop replying to customers, and this device will be unlinked from WhatsApp.
        </p>

        <div style="padding:11px 13px; border-radius:12px; background:var(--wa-surface, #202c33); border:1px solid var(--wa-border-soft, #2a3942); display:flex; align-items:flex-start; gap:10px; font-size:12.5px; line-height:1.45; color:var(--wa-text-2, #8696a0);">
          <span class="material-symbols-outlined" style="font-size:18px; color:var(--wa-accent, #00a884); flex-shrink:0; margin-top:1px;">qr_code_2</span>
          <span>Click <strong style="color:var(--wa-text, #e9edef);">Reconnect WhatsApp</strong> afterwards to get a fresh QR code and pair another number.</span>
        </div>

        <div style="display:flex; align-items:center; justify-content:flex-end; gap:10px; margin-top:2px; flex-wrap:wrap;">
          <button type="button" id="wa-disconnect-cancel" class="wa-disconnect-cancel-btn">Cancel</button>
          <button type="button" id="wa-disconnect-confirm" class="wa-disconnect-confirm-btn">
            <span class="material-symbols-outlined" style="font-size:18px;">link_off</span>
            Disconnect
          </button>
        </div>
      </div>
    `;

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeWith(false);
      }
    };
    const closeWith = (confirmed) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKeyDown);
      modal.remove();
      resolve(confirmed);
    };

    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeWith(false);
    });
    modal.querySelector('#wa-disconnect-close')?.addEventListener('click', () => closeWith(false));
    modal.querySelector('#wa-disconnect-cancel')?.addEventListener('click', () => closeWith(false));
    modal.querySelector('#wa-disconnect-confirm')?.addEventListener('click', () => closeWith(true));

    document.addEventListener('keydown', onKeyDown);
    document.body.appendChild(modal);
    modal.querySelector('#wa-disconnect-cancel')?.focus();
  });
}
