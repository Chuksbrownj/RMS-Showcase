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

let container = null;
let currentPhone = null;
let refreshInterval = null;
let waStateInterval = null;
let waBankUnsub = null;
let waMsgListener = null;
let wsOrderChangedListener = null;
let attachDocClickListener = null;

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
  const bankPillText = document.getElementById('wa-bank-pill-text');
  if (!bankPillText) return;
  const { bankName, accountNumber } = resolveEffectiveWhatsAppBank();
  if (bankName && accountNumber) {
    bankPillText.textContent = `${bankName}: ${accountNumber}`;
  } else if (accountNumber) {
    bankPillText.textContent = `Acct: ${accountNumber}`;
  } else {
    bankPillText.textContent = 'Set Bank Account';
  }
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
  } catch (_) {}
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
    <div style="background:#111b21; border:1px solid #222d34; border-radius:14px; max-width:400px; width:100%; overflow:hidden; box-shadow:0 12px 32px rgba(0,0,0,0.6);">
      <div style="padding:14px 18px; border-bottom:1px solid #222d34; background:#202c33; display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span class="material-symbols-outlined" style="color:#00a884; font-size:20px;">account_balance</span>
          <strong style="color:#e9edef; font-size:14px;">WhatsApp Receiving Bank Account</strong>
        </div>
        <button type="button" id="btn-close-wa-bank-info" style="background:none; border:none; color:#8696a0; cursor:pointer; padding:2px;">
          <span class="material-symbols-outlined" style="font-size:18px;">close</span>
        </button>
      </div>
      <div style="padding:18px; display:flex; flex-direction:column; gap:10px;">
        <div style="background:#182229; border:1px solid #2a3942; border-radius:10px; padding:12px 14px; display:flex; flex-direction:column; gap:4px;">
          <div style="font-size:11px; text-transform:uppercase; color:#8696a0; font-weight:700;">Bank Name</div>
          <div style="font-size:14px; font-weight:700; color:#e9edef;">${escapeHtml(bankName || 'Not Set')}</div>
          <div style="font-size:11px; text-transform:uppercase; color:#8696a0; font-weight:700; margin-top:6px;">Account Number</div>
          <div style="font-size:16px; font-weight:800; color:#00a884; letter-spacing:0.5px;">${escapeHtml(accountNumber || 'Not Set')}</div>
          <div style="font-size:11px; text-transform:uppercase; color:#8696a0; font-weight:700; margin-top:6px;">Account Name</div>
          <div style="font-size:13px; font-weight:600; color:#d1d7db;">${escapeHtml(accountName || 'UJ Kitchen & Bar')}</div>
        </div>
        <div style="font-size:11.5px; color:#8696a0; line-height:1.45;">
          Only Direct Bank Transfer is accepted for WhatsApp orders. Ask a Superadmin to update this account under Settings → General → WhatsApp Hub.
        </div>
        <button type="button" id="btn-copy-wa-bank-info" style="height:38px; background:#00a884; border:none; border-radius:8px; color:#111b21; font-size:12.5px; font-weight:800; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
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

let waInChatSearchOpen = false;
let waInChatSearchQuery = '';
let waInChatMatchIndex = 0;
let waInChatTotalHits = 0;
let chatSearchKeyListener = null;
let scrollPinGeneration = 0;
let activeScrollCleanup = null;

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
      thumb.innerHTML = `<span class="material-symbols-outlined" style="font-size:22px;color:#53bdeb;">description</span>`;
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
      micBtn.style.color = '#ef4444';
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
      micBtn.style.color = '#00a884';
      micBtn.style.background = '#2a3942';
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
  stopUnseenTicker();
}

function stopScrollPin() {
  scrollPinGeneration++;
  if (activeScrollCleanup) {
    try { activeScrollCleanup(); } catch (_) {}
    activeScrollCleanup = null;
  }
}

function updateScrollBottomButton(listEl) {
  const btn = document.getElementById('btn-chat-scroll-bottom');
  if (!btn || !listEl) return;
  const distFromBottom = listEl.scrollHeight - listEl.clientHeight - listEl.scrollTop;
  const hasMsgs = !!listEl.querySelector('.ai-msg-wrap');
  btn.style.display = (hasMsgs && distFromBottom > 140) ? 'flex' : 'none';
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
    try { ro.observe(listEl); } catch (_) {}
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
      try { ro.disconnect(); } catch (_) {}
    }
    mediaListeners.forEach(([el, evt, fn]) => {
      try { el.removeEventListener(evt, fn); } catch (_) {}
    });
    mediaListeners.length = 0;
    try {
      listEl.removeEventListener('wheel', onWheel);
      listEl.removeEventListener('touchstart', onTouchOrPointer);
      listEl.removeEventListener('pointerdown', onTouchOrPointer);
    } catch (_) {}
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
    toggleBtn.style.background = waInChatSearchOpen ? 'rgba(0,168,132,0.18)' : '#2a3942';
    toggleBtn.style.borderColor = waInChatSearchOpen ? '#00a884' : '#3b4a54';
    const icon = toggleBtn.querySelector('.material-symbols-outlined');
    if (icon) icon.style.color = waInChatSearchOpen ? '#00a884' : '#8696a0';
  }
  if (input && input.value !== waInChatSearchQuery) {
    input.value = waInChatSearchQuery;
  }

  const hasQuery = waInChatSearchQuery.trim() !== '';
  if (countEl) {
    if (!hasQuery) {
      countEl.textContent = '';
      countEl.style.color = '#8696a0';
    } else if (waInChatTotalHits === 0) {
      countEl.textContent = '0 / 0';
      countEl.style.color = '#fca5a5';
    } else {
      countEl.textContent = `${waInChatMatchIndex + 1} / ${waInChatTotalHits}`;
      countEl.style.color = '#00a884';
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
    try { waBankUnsub(); } catch (_) {}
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

  // Fresh mount on this screen: ensure the active conversation re-paints cleanly
  // at the newest message (never stuck at top from a previous visit).
  renderedChatPhone = null;
  cachedMsgs = [];
  resetTranscriptState();
  resetInChatSearchState({ keepBarClosed: true });

  container = el;
  el.innerHTML = `
    <div class="ai-assistant-root" style="display:flex; flex-direction:column; height:100%; width:100%; min-height:0; flex:1; overflow:hidden; box-sizing:border-box;">
      <!-- Top Header -->
      <div style="display:flex; justify-content:space-between; align-items:center; padding:12px 24px 10px; border-bottom:1px solid var(--color-surface-container-high); background:var(--color-surface); flex-shrink:0;">
        <div style="display:flex; align-items:center; gap:12px;">
          <span class="material-symbols-outlined" style="color:#00a884; font-size:28px;">chat</span>
          <div>
            <div style="display:flex; align-items:center; gap:8px;">
              <h1 class="text-headline-sm" style="font-weight:800; color:var(--color-on-surface); margin:0;">AI Assistant &amp; WhatsApp Hub</h1>
              <span class="chip pos-nodot-chip" style="font-size:10px; padding:2px 8px; background:rgba(0,168,132,0.15); color:#00a884; font-weight:700; border-radius:12px; border:1px solid rgba(0,168,132,0.3); display:inline-flex; align-items:center; gap:4px;">
                <span class="material-symbols-outlined" style="font-size:13px;">payments</span> Transfer Only
              </span>
            </div>
            <div class="text-label-md text-on-surface-variant" style="font-weight:600; font-size:11px;">Dedicated Online Fulfillment Entity · Pre-Paid Orders</div>
          </div>
        </div>
        <div style="display:flex; gap:10px; align-items:center;">
          <div id="wa-bank-pill" style="display:flex; align-items:center; gap:6px; background:#202c33; border:1px solid #3b4a54; border-radius:8px; padding:4px 10px; font-size:11.5px; font-weight:600; color:#e9edef; cursor:pointer;" title="Click to view/edit WhatsApp pre-bill bank account in Settings">
            <span class="material-symbols-outlined" style="font-size:16px; color:#00a884;">account_balance</span>
            <span id="wa-bank-pill-text">Bank: Loading...</span>
          </div>
          <button id="btn-wa-zreport" class="btn btn-secondary btn-sm" style="font-size:11px; font-weight:700; height:32px; border-radius:8px; display:flex; align-items:center; gap:5px; border-color:rgba(0,168,132,0.5); color:#00a884;" title="Generate WhatsApp Shift &amp; End-of-Day Z-Report">
            <span class="material-symbols-outlined" style="font-size:16px;">receipt_long</span> Digital Z-Report
          </button>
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
      <div id="ai-assistant-split-container" style="display:flex; gap:0; padding:14px 24px 20px; flex:1; min-height:0; height:calc(100% - 64px); box-sizing:border-box; overflow:hidden;">
        <!-- Conversations List (WhatsApp styled sidebar) -->
        <div id="ai-conversations-sidebar" style="flex:0 0 350px; width:350px; min-width:280px; background:#111b21; border-radius:12px; border:1px solid #222d34; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 4px 20px rgba(0,0,0,0.3);">
          <!-- Top Tab Switcher: Chats vs Pending Bills -->
          <div style="padding:10px 12px; border-bottom:1px solid #222d34; background:#202c33; display:flex; align-items:center; justify-content:space-between; flex-shrink:0; gap:8px;">
            <div style="display:flex; gap:4px; background:#111b21; padding:3px; border-radius:8px; border:1px solid #2a3942; flex:1;">
              <button type="button" id="tab-btn-chats" class="wa-sidebar-tab wa-sidebar-tab--active" style="flex:1; padding:6px 8px; border:none; border-radius:6px; font-size:12px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:5px; background:#00a884; color:#111b21; transition:all 0.15s;">
                <span class="material-symbols-outlined" style="font-size:16px;">chat</span> Chats
                <span id="wa-chats-count-badge" style="font-size:10px; background:rgba(0,0,0,0.25); padding:1px 6px; border-radius:10px;">0</span>
              </button>
              <button type="button" id="tab-btn-bills" class="wa-sidebar-tab" style="flex:1; padding:6px 8px; border:none; border-radius:6px; font-size:12px; font-weight:700; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:5px; background:transparent; color:#8696a0; transition:all 0.15s; position:relative;">
                <span class="material-symbols-outlined" style="font-size:16px;">receipt_long</span> Pending Bills
                <span id="wa-bills-count-badge" style="font-size:10px; background:#2a3942; color:#e9edef; padding:1px 6px; border-radius:10px;">0</span>
                <span id="wa-bills-pulse-dot" style="display:none; position:absolute; top:4px; right:4px; width:8px; height:8px; border-radius:50%; background:#F59E0B;"></span>
              </button>
            </div>
          </div>
          <!-- Tab 1: Conversations List + General Search -->
          <div id="ai-chats-panel" style="flex:1; display:flex; flex-direction:column; min-height:0; overflow:hidden; background:#111b21;">
            <!-- Search Chats Input -->
            <div style="padding:8px 10px; border-bottom:1px solid #222d34; background:#111b21; flex-shrink:0;">
              <div style="display:flex; align-items:center; background:#202c33; border:1px solid #2a3942; border-radius:8px; padding:0 8px; height:34px; gap:6px;">
                <span class="material-symbols-outlined" style="color:#8696a0; font-size:17px; flex-shrink:0;">search</span>
                <input type="text" id="wa-chats-search-input" value="${escapeHtml(waChatsSearch)}" placeholder="Search chats, phone, order# or messages..." style="flex:1; min-width:0; background:transparent; border:none; outline:none; color:#e9edef; font-size:12.5px; user-select:text !important;" />
                <button type="button" id="btn-clear-chats-search" title="Clear search" style="display:${waChatsSearch ? 'flex' : 'none'}; background:none; border:none; color:#8696a0; cursor:pointer; padding:2px; align-items:center; justify-content:center; flex-shrink:0;">
                  <span class="material-symbols-outlined" style="font-size:16px;">close</span>
                </button>
              </div>
            </div>
            <div id="ai-conversation-list" style="flex:1; min-height:0; overflow-y:auto; background:#111b21;">
              <!-- Loaded dynamically -->
            </div>
          </div>
          <!-- Tab 2: WhatsApp Entity Pending Bills Panel -->
          <div id="ai-pending-bills-panel" style="display:none; flex:1; flex-direction:column; min-height:0; overflow:hidden; background:#111b21;">
            <!-- Filter Pills Bar -->
            <div id="wa-bills-filter-bar" style="padding:8px 10px; background:#182229; border-bottom:1px solid #222d34; display:flex; align-items:center; gap:6px; overflow-x:auto; flex-shrink:0; width:100%; box-sizing:border-box;">
              <button type="button" class="wa-bill-filter-chip wa-bill-filter-chip--active" data-filter="all" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:1px solid #00a884; background:#00a884; color:#111b21; cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>All</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(17,27,33,0.75); color:#e9edef;"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="needs_fee" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:1px solid #3b4a54; background:#202c33; color:#F59E0B; cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>Needs Fee</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(245,158,11,0.22); color:#F59E0B;"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="awaiting_payment" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:1px solid #3b4a54; background:#202c33; color:#53bdeb; cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>Awaiting Pay</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(83,189,235,0.2); color:#53bdeb;"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="receipt_uploaded" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:1px solid #3b4a54; background:#202c33; color:#00a884; cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>Verify Receipt</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(0,168,132,0.22); color:#00a884;"></span>
              </button>
              <button type="button" class="wa-bill-filter-chip" data-filter="confirmed" style="flex:1 0 auto; display:inline-flex; align-items:center; justify-content:center; gap:5px; padding:5px 10px; font-size:11px; font-weight:700; border-radius:12px; border:1px solid #3b4a54; background:#202c33; color:#a855f7; cursor:pointer; white-space:nowrap; transition:all 0.15s;">
                <span>In Kitchen</span><span class="wa-filter-count" style="display:none; font-size:10px; font-weight:800; padding:0 5px; min-width:16px; height:16px; line-height:16px; text-align:center; border-radius:999px; background:rgba(168,85,247,0.22); color:#c084fc;"></span>
              </button>
            </div>
            <!-- Search Bills Input -->
            <div style="padding:8px 10px; border-bottom:1px solid #222d34; background:#111b21;">
              <div style="display:flex; align-items:center; background:#202c33; border:1px solid #2a3942; border-radius:8px; padding:0 8px; height:32px; gap:6px;">
                <span class="material-symbols-outlined" style="color:#8696a0; font-size:16px; flex-shrink:0;">search</span>
                <input type="text" id="wa-bills-search-input" value="${escapeHtml(waBillsSearch)}" placeholder="Search bills by order#, customer, phone..." style="flex:1; min-width:0; background:transparent; border:none; outline:none; color:#e9edef; font-size:12px; user-select:text !important;" />
                <button type="button" id="btn-clear-bills-search" title="Clear search" style="display:${waBillsSearch ? 'flex' : 'none'}; background:none; border:none; color:#8696a0; cursor:pointer; padding:2px; align-items:center; justify-content:center; flex-shrink:0;">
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
        <div id="ai-chat-main-panel" style="flex:1; min-width:320px; background:#0b141a; border-radius:12px; border:1px solid #222d34; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 4px 20px rgba(0,0,0,0.3);">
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
              <button type="button" id="btn-chat-search" class="btn btn-sm" title="Search in this chat (Ctrl+F)" style="background:#2a3942; color:#e9edef; border:1px solid #3b4a54; font-size:12px; font-weight:600; border-radius:8px; height:32px; width:34px; padding:0; display:flex; align-items:center; justify-content:center; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:18px; color:#8696a0;">search</span>
              </button>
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

          <!-- In-Chat Search Bar (WhatsApp-style) -->
          <div id="ai-chat-search-bar" style="display:none; align-items:center; gap:8px; padding:8px 16px; background:#182229; border-bottom:1px solid #222d34; flex-shrink:0;">
            <div style="flex:1; min-width:0; display:flex; align-items:center; gap:6px; background:#202c33; border:1px solid #2a3942; border-radius:8px; padding:0 10px; height:34px;">
              <span class="material-symbols-outlined" style="font-size:17px; color:#00a884; flex-shrink:0;">search</span>
              <input type="text" id="ai-chat-search-input" placeholder="Search messages in this chat..." style="flex:1; min-width:0; background:transparent; border:none; outline:none; color:#e9edef; font-size:12.5px; user-select:text !important;" />
              <span id="ai-chat-search-count" style="font-size:11.5px; font-weight:700; color:#8696a0; white-space:nowrap; font-variant-numeric:tabular-nums;"></span>
            </div>
            <button type="button" id="btn-chat-search-prev" title="Previous (older) match (Shift+Enter)" style="width:32px; height:32px; border-radius:8px; background:#202c33; border:1px solid #3b4a54; color:#e9edef; display:flex; align-items:center; justify-content:center; cursor:pointer; opacity:0.4;" disabled>
              <span class="material-symbols-outlined" style="font-size:18px;">keyboard_arrow_up</span>
            </button>
            <button type="button" id="btn-chat-search-next" title="Next (newer) match (Enter)" style="width:32px; height:32px; border-radius:8px; background:#202c33; border:1px solid #3b4a54; color:#e9edef; display:flex; align-items:center; justify-content:center; cursor:pointer; opacity:0.4;" disabled>
              <span class="material-symbols-outlined" style="font-size:18px;">keyboard_arrow_down</span>
            </button>
            <button type="button" id="btn-chat-search-close" title="Close search (Esc)" style="width:32px; height:32px; border-radius:8px; background:#202c33; border:1px solid #3b4a54; color:#8696a0; display:flex; align-items:center; justify-content:center; cursor:pointer;">
              <span class="material-symbols-outlined" style="font-size:18px;">close</span>
            </button>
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

          <!-- Chat Messages List + Floating Scroll-to-Bottom Button -->
          <div style="position:relative; flex:1; min-height:0; display:flex; flex-direction:column; overflow:hidden;">
            <div id="ai-message-list" style="flex:1; min-height:0; overflow-y:auto; padding:16px 20px; display:flex; flex-direction:column; gap:6px; background-color:#0b141a; background-image:radial-gradient(rgba(255,255,255,0.03) 1px, transparent 1px); background-size:24px 24px;">
              <div style="display:flex; flex-direction:column; align-items:center; justify-content:center; height:100%; color:#8696a0; gap:14px; padding:40px; text-align:center;">
                <div style="width:72px; height:72px; border-radius:50%; background:#202c33; display:flex; align-items:center; justify-content:center;">
                  <span class="material-symbols-outlined" style="font-size:38px; color:#00a884;">chat</span>
                </div>
                <h3 style="font-size:18px; color:#e9edef; margin:0; font-weight:600;">WhatsApp for UJ Assistant</h3>
                <p style="font-size:13px; max-width:360px; line-height:1.5; margin:0; color:#8696a0;">Select a chat to view messages or take over handling.</p>
              </div>
            </div>
            <button type="button" id="btn-chat-scroll-bottom" title="Scroll to latest message" style="display:none; position:absolute; right:18px; bottom:14px; width:40px; height:40px; border-radius:50%; background:#202c33; border:1px solid #3b4a54; color:#e9edef; align-items:center; justify-content:center; cursor:pointer; box-shadow:0 4px 14px rgba(0,0,0,0.45); z-index:20; transition:all 0.15s ease;">
              <span class="material-symbols-outlined" style="font-size:22px; color:#00a884;">keyboard_arrow_down</span>
            </button>
          </div>

          <!-- In-Chat Order Staging & Verification Panel -->
          <div id="ai-chat-staging-panel" style="display:none; border-top:1px solid #222d34; background:#182229; flex-shrink:0;"></div>

          <!-- Attachment Preview Bar -->
          <div id="ai-chat-attachment-preview" style="display:none; padding:8px 16px; background:#182229; border-top:1px solid #222d34; align-items:center; justify-content:space-between; gap:10px; flex-shrink:0;">
            <div style="display:flex; align-items:center; gap:10px; overflow:hidden;">
              <div id="ai-attachment-thumb" style="width:36px; height:36px; border-radius:6px; background:#2a3942; display:flex; align-items:center; justify-content:center; overflow:hidden; flex-shrink:0;"></div>
              <div style="display:flex; flex-direction:column; overflow:hidden;">
                <span id="ai-attachment-name" style="font-size:12.5px; font-weight:600; color:#e9edef; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:280px;"></span>
                <span id="ai-attachment-size" style="font-size:10.5px; color:#8696a0;"></span>
              </div>
            </div>
            <button type="button" id="btn-remove-attachment" style="background:none; border:none; color:#fca5a5; cursor:pointer; display:flex; align-items:center; padding:4px;" title="Remove attachment">
              <span class="material-symbols-outlined" style="font-size:18px;">close</span>
            </button>
          </div>

          <!-- Chat Input Area -->
          <div id="ai-message-input-area" style="position:relative; padding:10px 16px; border-top:1px solid #222d34; background:#202c33; display:none; align-items:center; gap:10px; flex-shrink:0;">
            <!-- Hidden File Inputs -->
            <input type="file" id="ai-file-image" accept="image/*" style="display:none;" />
            <input type="file" id="ai-file-doc" accept=".pdf,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain" style="display:none;" />

            <!-- Attach (+) Button -->
            <div style="position:relative;">
              <button type="button" id="btn-chat-attach" style="width:38px; height:38px; border-radius:50%; background:#2a3942; border:1px solid #3b4a54; color:#00a884; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;" title="Attach photo or document">
                <span class="material-symbols-outlined" style="font-size:22px;">add</span>
              </button>

              <!-- Attach Menu Popover -->
              <div id="ai-attach-menu" style="display:none; position:absolute; bottom:48px; left:0; background:#202c33; border:1px solid #3b4a54; border-radius:12px; padding:6px; box-shadow:0 8px 24px rgba(0,0,0,0.5); z-index:100; min-width:180px; flex-direction:column; gap:2px;">
                <button type="button" id="btn-attach-photo" style="display:flex; align-items:center; gap:10px; width:100%; height:38px; padding:0 12px; background:none; border:none; border-radius:8px; color:#e9edef; font-size:13px; font-weight:500; cursor:pointer; text-align:left;">
                  <span class="material-symbols-outlined" style="font-size:20px; color:#00a884;">image</span>
                  Photos & Images
                </button>
                <button type="button" id="btn-attach-doc" style="display:flex; align-items:center; gap:10px; width:100%; height:38px; padding:0 12px; background:none; border:none; border-radius:8px; color:#e9edef; font-size:13px; font-weight:500; cursor:pointer; text-align:left;">
                  <span class="material-symbols-outlined" style="font-size:20px; color:#53bdeb;">description</span>
                  Document / PDF
                </button>
              </div>
            </div>

            <!-- Text Input Container -->
            <div id="ai-input-container" style="flex:1; display:flex; align-items:center;">
              <input type="text" id="ai-message-input" style="width:100%; height:42px; background:#2a3942; border:1px solid #3b4a54; border-radius:24px; padding:0 18px; color:#e9edef; font-size:14px; outline:none; box-sizing:border-box; user-select:text !important;" placeholder="Type message to customer..." />
            </div>

            <!-- Active Voice Recording Container -->
            <div id="ai-recording-container" style="display:none; flex:1; height:42px; background:#2a1f24; border:1px solid #7f1d1d; border-radius:24px; padding:0 14px; align-items:center; justify-content:space-between; gap:10px;">
              <div style="display:flex; align-items:center; gap:8px;">
                <span class="material-symbols-outlined" style="font-size:18px; color:#ef4444;">radio_button_checked</span>
                <span id="ai-recording-timer" style="font-size:13px; font-weight:600; color:#fca5a5; font-variant-numeric:tabular-nums;">00:00</span>
              </div>
              <button type="button" id="btn-cancel-voice-record" style="height:28px; padding:0 12px; background:rgba(255,255,255,0.08); border:none; border-radius:14px; color:#e9edef; font-size:12px; cursor:pointer;" title="Cancel recording">
                Cancel
              </button>
            </div>

            <!-- Microphone Button (Record Voice Note) -->
            <button type="button" id="btn-mic-voice-record" style="width:40px; height:40px; border-radius:50%; background:#2a3942; border:1px solid #3b4a54; color:#00a884; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0;" title="Record voice note">
              <span class="material-symbols-outlined" style="font-size:20px;">mic</span>
            </button>

            <!-- Send Button -->
            <button id="btn-send-message" style="width:40px; height:40px; border-radius:50%; background:#00a884; border:none; color:#111b21; display:flex; align-items:center; justify-content:center; cursor:pointer; flex-shrink:0; transition:transform 0.15s;" title="Send message">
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
        tabChats.style.background = '#00a884';
        tabChats.style.color = '#111b21';
      }
      if (tabBills) {
        tabBills.style.background = 'transparent';
        tabBills.style.color = '#8696a0';
      }
      if (chatsPanel) chatsPanel.style.display = 'flex';
      if (billsPanel) billsPanel.style.display = 'none';
      renderConversationList(cachedConvos);
    } else {
      if (tabBills) {
        tabBills.style.background = '#00a884';
        tabBills.style.color = '#111b21';
      }
      if (tabChats) {
        tabChats.style.background = 'transparent';
        tabChats.style.color = '#8696a0';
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
        c.style.background = '#202c33';
        c.style.borderColor = '#3b4a54';
        const f = c.dataset.filter;
        c.style.color = f === 'needs_fee' ? '#F59E0B' : (f === 'awaiting_payment' ? '#53bdeb' : (f === 'receipt_uploaded' ? '#00a884' : (f === 'confirmed' ? '#a855f7' : '#8696a0')));
        const badge = c.querySelector('.wa-filter-count');
        if (badge) {
          if (f === 'needs_fee') {
            badge.style.background = 'rgba(245,158,11,0.22)';
            badge.style.color = '#F59E0B';
          } else if (f === 'awaiting_payment') {
            badge.style.background = 'rgba(83,189,235,0.2)';
            badge.style.color = '#53bdeb';
          } else if (f === 'receipt_uploaded') {
            badge.style.background = 'rgba(0,168,132,0.22)';
            badge.style.color = '#00a884';
          } else if (f === 'confirmed') {
            badge.style.background = 'rgba(168,85,247,0.22)';
            badge.style.color = '#c084fc';
          } else {
            badge.style.background = '#2a3942';
            badge.style.color = '#e9edef';
          }
        }
      });
      chip.classList.add('wa-bill-filter-chip--active');
      chip.style.background = '#00a884';
      chip.style.borderColor = '#00a884';
      chip.style.color = '#111b21';
      const activeBadge = chip.querySelector('.wa-filter-count');
      if (activeBadge) {
        activeBadge.style.background = 'rgba(17,27,33,0.75)';
        activeBadge.style.color = '#e9edef';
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
    } else if (e.key === 'Escape' && waInChatSearchOpen) {
      e.preventDefault();
      closeInChatSearch();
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
      renderedChatPhone = null;
      cachedMsgs = [];
      resetTranscriptState();
      resetInChatSearchState({ keepBarClosed: true });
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
      if (attachMenu && !attachMenu.contains(e.target) && e.target !== btnAttach) {
        attachMenu.style.display = 'none';
      }
    };
    document.addEventListener('click', attachDocClickListener);
  }

  const btnAttachPhoto = document.getElementById('btn-attach-photo');
  const fileImage = document.getElementById('ai-file-image');
  if (btnAttachPhoto && fileImage) {
    btnAttachPhoto.addEventListener('click', () => {
      if (attachMenu) attachMenu.style.display = 'none';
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
    btnAttachDoc.addEventListener('click', () => {
      if (attachMenu) attachMenu.style.display = 'none';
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
        const res = await aiStore.sendMessage(currentPhone, '', {
          mimetype: audioData.mimetype,
          base64: audioData.base64,
          filename: audioData.filename,
          duration: audioData.duration || 2
        });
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
      await aiStore.sendMessage(currentPhone, text, media ? {
        mimetype: media.mimetype,
        base64: media.base64,
        filename: media.filename
      } : null);
      input.value = '';
      clearAttachmentPreview();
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

  // Re-entering the screen must not leave the previous screen's timers running.
  const isAiScreenActive = () =>
    !!container && container.isConnected && container.classList.contains('screen--active');

  // Keep the header honest about the live WhatsApp state.
  let waPollFailures = 0;
  async function refreshWaConnectionState() {
    if (!isAiScreenActive()) return;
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
      pill.dataset.waState = 'warning';
      pill.style.color = '';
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
    pill.style.color = '';
    if (connected) {
      pill.textContent = `WhatsApp: ${status.phoneNumber || 'connected'}`;
      pill.dataset.waState = 'connected';
      btn.style.display = 'inline-flex';
      reconnect.innerHTML = '<span class="material-symbols-outlined">qr_code_scanner</span> Reconnect WhatsApp';
    } else if (needsRelink) {
      pill.textContent = 'WhatsApp: needs re-linking';
      pill.dataset.waState = 'error';
      btn.style.display = 'none';
      reconnect.innerHTML = '<span class="material-symbols-outlined">qr_code_scanner</span> Reconnect WhatsApp';
    } else if (byUser) {
      pill.textContent = 'WhatsApp: disconnected';
      pill.dataset.waState = 'error';
      btn.style.display = 'none';
      reconnect.innerHTML = '<span class="material-symbols-outlined">qr_code_scanner</span> Connect WhatsApp';
    } else {
      pill.textContent = `WhatsApp: ${state}`;
      pill.dataset.waState = 'warning';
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
  await loadConversations();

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

  // Real-time update whenever a WhatsApp message arrives via WebSocket
  waMsgListener = () => {
    if (!isAiScreenActive()) return;
    loadConversations();
    if (currentPhone) loadConversation(currentPhone, true);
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
  } catch (_) {}
  return DEFAULT_AI_SIDEBAR_WIDTH;
}

function initAiResizer(el) {
  if (activeAiResizerCleanup) {
    try { activeAiResizerCleanup(); } catch (_) {}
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

  const persistWidth = (widthToSave) => {
    const containerWidth = splitContainer.getBoundingClientRect().width || window.innerWidth;
    const maxAllowedWidth = Math.min(MAX_AI_SIDEBAR_WIDTH, Math.max(MIN_AI_SIDEBAR_WIDTH, Math.floor(containerWidth - 320)));
    const finalWidth = Math.min(Math.max(Math.round(widthToSave), MIN_AI_SIDEBAR_WIDTH), maxAllowedWidth);

    sidebar.style.width = `${finalWidth}px`;
    sidebar.style.flex = `0 0 ${finalWidth}px`;

    try {
      localStorage.setItem(STORAGE_AI_SIDEBAR_WIDTH_KEY, String(finalWidth));
    } catch (_) {}
    return finalWidth;
  };

  const onDragMove = (clientX) => {
    if (!isDragging) return;
    const deltaX = clientX - startX;
    const containerWidth = splitContainer.getBoundingClientRect().width || window.innerWidth;
    const maxAllowedWidth = Math.min(MAX_AI_SIDEBAR_WIDTH, Math.max(MIN_AI_SIDEBAR_WIDTH, Math.floor(containerWidth - 320)));
    const newWidth = Math.min(Math.max(startWidth + deltaX, MIN_AI_SIDEBAR_WIDTH), maxAllowedWidth);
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

  const commitDrag = () => {
    resizer.classList.remove('ai-pane-resizer--dragging');
    document.body.classList.remove('ai-resizing');
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;

    if (activePointerId !== null && resizer.releasePointerCapture) {
      try { resizer.releasePointerCapture(activePointerId); } catch (_) {}
    }
    activePointerId = null;
    cleanupListeners();

    const saveWidth = hasMoved ? lastDragWidth
      : (sidebar.getBoundingClientRect().width || currentSavedWidth);
    persistWidth(saveWidth);
    hasMoved = false;
  };

  const onDragEnd = () => {
    if (!isDragging) return;
    isDragging = false;
    commitDrag();
  };

  const onPointerCancel = () => {
    if (!isDragging) return;
    isDragging = false;
    resizer.classList.remove('ai-pane-resizer--dragging');
    document.body.classList.remove('ai-resizing');
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = false;
    if (activePointerId !== null && resizer.releasePointerCapture) {
      try { resizer.releasePointerCapture(activePointerId); } catch (_) {}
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

  const onDragStart = (clientX, pointerId, e) => {
    if (isDragging) return;
    if (e && e.cancelable) e.preventDefault();
    isDragging = true;
    if (typeof window !== 'undefined') window.__rmsActiveDragOrResize = true;
    hasMoved = false;
    lastDragWidth = 0;
    startX = clientX;
    startWidth = sidebar.getBoundingClientRect().width || getSavedAiSidebarWidth();
    activePointerId = pointerId !== undefined ? pointerId : null;

    resizer.classList.add('ai-pane-resizer--dragging');
    document.body.classList.add('ai-resizing');

    if (pointerId !== undefined && resizer.setPointerCapture) {
      try { resizer.setPointerCapture(pointerId); } catch (_) {}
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
    onDragStart(e.clientX, e.pointerId, e);
  });

  resizer.addEventListener('touchstart', (e) => {
    if (isDragging) return;
    if (e.touches && e.touches[0]) {
      onDragStart(e.touches[0].clientX, undefined, e);
    }
  }, { passive: false });

  resizer.addEventListener('mousedown', (e) => {
    onDragStart(e.clientX, undefined, e);
  });

  resizer.addEventListener('dblclick', () => {
    persistWidth(DEFAULT_AI_SIDEBAR_WIDTH);
    showToast(`Conversations pane reset to ${DEFAULT_AI_SIDEBAR_WIDTH}px`, 'info');
  });

  const onWindowResize = () => {
    if (isDragging) return;
    const containerWidth = splitContainer.getBoundingClientRect().width || window.innerWidth;
    const maxAllowedWidth = Math.min(MAX_AI_SIDEBAR_WIDTH, Math.max(MIN_AI_SIDEBAR_WIDTH, Math.floor(containerWidth - 320)));
    const currentWidth = parseInt(sidebar.style.width, 10) || currentSavedWidth;
    if (currentWidth > maxAllowedWidth) {
      persistWidth(maxAllowedWidth);
    }
  };
  window.addEventListener('resize', onWindowResize);

  activeAiResizerCleanup = () => {
    cleanupListeners();
    window.removeEventListener('resize', onWindowResize);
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
  cachedConvos = convos;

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

  // Update Sidebar Tab Count Badges
  const chatsBadge = document.getElementById('wa-chats-count-badge');
  if (chatsBadge) chatsBadge.textContent = String(convos.length);
  const billsBadge = document.getElementById('wa-bills-count-badge');
  if (billsBadge) billsBadge.textContent = String(pendingBills.length);
  const pulseDot = document.getElementById('wa-bills-pulse-dot');
  const hasUrgentBill = pendingBills.some(b => b.orderStage === 'PAYMENT_SUBMITTED' || b.orderStage === 'AWAITING_CHARGES');
  if (pulseDot) pulseDot.style.display = hasUrgentBill ? 'block' : 'none';
  updateWaBillFilterCounts(pendingBills);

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

function renderConversationList(convos) {
  const listEl = document.getElementById('ai-conversation-list');
  if (!listEl) return;

  const list = Array.isArray(convos) ? convos : [];
  if (list.length === 0) {
    listEl.innerHTML = '<div style="padding:32px 16px;text-align:center;color:#8696a0;font-size:13px;">No conversations found.</div>';
    return;
  }

  const q = waChatsSearch.trim().toLowerCase();
  const filtered = q ? list.filter(c => conversationMatchesSearch(c, q)) : list;

  if (filtered.length === 0) {
    listEl.innerHTML = `<div style="padding:32px 16px;text-align:center;color:#8696a0;font-size:12.5px;">No chats match "${escapeHtml(waChatsSearch)}".</div>`;
    return;
  }

  listEl.innerHTML = filtered.map(c => {
    const ident = conversationIdentity(c);
    const hasBoth = ident.hasName && !!ident.number;
    const namePart = escapeHtml(ident.hasName ? ident.name : (ident.number || 'WhatsApp Guest'));
    const phoneBadge = hasBoth
      ? `<span style="color:#00a884;font-size:11.5px;font-weight:600;background:rgba(0,168,132,0.12);padding:1px 6px;border-radius:4px;flex-shrink:0;">${escapeHtml(ident.number)}</span>`
      : '';
    const serverHit = q ? waChatsServerSearchResults.get(c.phone) : null;
    const lastTextLower = (c.last_message_text || '').toLowerCase();
    const showMatchSnippet = serverHit && serverHit.text && !lastTextLower.includes(q);
    const subText = showMatchSnippet
      ? `<span style="color:#00a884;font-weight:700;">Match:</span> ${escapeHtml(serverHit.text)}`
      : escapeHtml(c.last_message_text || '');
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
             ${escapeHtml(c.handover_reason || 'Assistant asked for a staff member')}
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
             <strong style="color:#00a884;">${escapeHtml(c.orders[0].order_id)}</strong>
             ${formatCurrency(c.orders[0].total)}
             ${c.orders.length > 1 ? `+${c.orders.length - 1} more` : ''}
           </span>
         </div>`
      : '';

    return `
    <div class="ai-convo-item ${isActive ? 'active' : ''} ${needsStaff ? 'needs-handover' : ''}"
         data-phone="${escapeHtml(c.phone)}" style="${rowStyle}">
      ${avatar}
      <div style="flex:1;min-width:0;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px;gap:6px;">
          <div style="display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;">
            <span style="color:#e9edef;font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${namePart}</span>
            ${phoneBadge}
          </div>
          <div style="display:flex;align-items:center;gap:4px;flex-shrink:0;">
            ${(c.order_stage === 'AWAITING_CHARGES') ? '<span style="font-size:9.5px;font-weight:800;padding:2px 5px;border-radius:4px;background:rgba(245,158,11,0.25);color:#F59E0B;border:1px solid rgba(245,158,11,0.6);">ADD CHARGES</span>' : (c.order_stage === 'AWAITING_PAYMENT') ? '<span style="font-size:9.5px;font-weight:800;padding:2px 5px;border-radius:4px;background:rgba(59,130,246,0.25);color:#60A5FA;border:1px solid rgba(59,130,246,0.6);">AWAITING PAYMENT</span>' : (c.order_stage === 'PAYMENT_SUBMITTED') ? '<span style="font-size:9.5px;font-weight:800;padding:2px 5px;border-radius:4px;background:rgba(0,168,132,0.25);color:#00a884;border:1px solid rgba(0,168,132,0.6);">VERIFY PAYMENT</span>' : ''}
            <span style="font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;flex-shrink:0;background:${c.handling_state === 'AI_HANDLING' ? 'rgba(0,168,132,0.18)' : 'rgba(245,158,11,0.18)'};color:${c.handling_state === 'AI_HANDLING' ? '#00a884' : '#F59E0B'};border:1px solid ${c.handling_state === 'AI_HANDLING' ? 'rgba(0,168,132,0.4)' : 'rgba(245,158,11,0.4)'};">${c.handling_state === 'AI_HANDLING' ? 'AI' : 'STAFF'}</span>
          </div>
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
      const targetPhone = el.dataset.phone;
      if (currentPhone !== targetPhone) {
        // A different chat has its own "unseen" set; keeping the old one would
        // highlight this conversation's history as if it had just arrived.
        renderedChatPhone = null;
        cachedMsgs = [];
        resetTranscriptState();
      }
      resetInChatSearchState({ keepBarClosed: true });
      currentPhone = targetPhone;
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
      <div style="padding:32px 14px; text-align:center; color:#8696a0; font-size:12.5px;">
        <span class="material-symbols-outlined" style="font-size:36px; color:#3b4a54; margin-bottom:8px; display:block;">receipt_long</span>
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
      typeBadge = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(0,168,132,0.18); color:#00a884; border:1px solid rgba(0,168,132,0.4);">🛵 DELIVERY</span>`;
    } else if (isWalkIn) {
      typeBadge = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(59,130,246,0.18); color:#60A5FA; border:1px solid rgba(59,130,246,0.4);">🛍️ PICKUP</span>`;
    } else {
      typeBadge = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(168,85,247,0.18); color:#C084FC; border:1px solid rgba(168,85,247,0.4);">🍽️ ${escapeHtml(staged.table_label || 'DINE-IN')}</span>`;
    }

    let statusPill = '';
    let quickActionBtn = '';
    if (b.orderStage === 'AWAITING_CHARGES') {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(245,158,11,0.22); color:#F59E0B; border:1px solid rgba(245,158,11,0.5);">⚠️ Needs Fee</span>`;
      quickActionBtn = `<button type="button" class="btn-bill-action" data-action="fee" data-phone="${escapeHtml(b.phone)}" style="padding:4px 10px; font-size:11px; font-weight:700; border-radius:6px; background:#F59E0B; color:#111b21; border:none; cursor:pointer;">Set Fee &amp; Send</button>`;
    } else if (b.orderStage === 'PAYMENT_SUBMITTED' || b.receiptUrl) {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(0,168,132,0.22); color:#00a884; border:1px solid rgba(0,168,132,0.5); display:inline-flex; align-items:center; gap:4px;"><span style="width:6px; height:6px; border-radius:50%; background:#00a884; display:inline-block;"></span> Verify Receipt</span>`;
      quickActionBtn = `<button type="button" class="btn-bill-action" data-action="verify" data-phone="${escapeHtml(b.phone)}" style="padding:4px 10px; font-size:11px; font-weight:700; border-radius:6px; background:#00a884; color:#111b21; border:none; cursor:pointer;">🔍 Verify Now</button>`;
    } else if (b.orderStage === 'AWAITING_PAYMENT') {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(59,130,246,0.2); color:#60A5FA; border:1px solid rgba(59,130,246,0.4);">⏳ Awaiting Transfer</span>`;
      quickActionBtn = `<button type="button" class="btn-bill-action" data-action="resend" data-phone="${escapeHtml(b.phone)}" style="padding:4px 10px; font-size:11px; font-weight:600; border-radius:6px; background:#202c33; color:#e9edef; border:1px solid #3b4a54; cursor:pointer;">Resend Bill</button>`;
    } else if (b.orderStage === 'CONFIRMED') {
      statusPill = `<span style="font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; background:rgba(34,197,94,0.2); color:#4ade80; border:1px solid rgba(34,197,94,0.4);">🍳 Paid · In Kitchen</span>`;
      quickActionBtn = isDelivery
        ? `<button type="button" class="btn-bill-action" data-action="rider" data-phone="${escapeHtml(b.phone)}" style="padding:4px 10px; font-size:11px; font-weight:700; border-radius:6px; background:#00a884; color:#111b21; border:none; cursor:pointer;">Rider / Dispatch</button>`
        : `<button type="button" class="btn-bill-action" data-action="fulfill" data-order-id="${escapeHtml(b.orderId)}" data-phone="${escapeHtml(b.phone)}" style="padding:4px 10px; font-size:11px; font-weight:700; border-radius:6px; background:#00a884; color:#111b21; border:none; cursor:pointer;" title="Mark order as served/collected">✓ Mark Fulfilled</button>`;
    }

    const itemsSummary = (staged.items || []).map(it => `${it.quantity}x ${it.name}`).join(', ') || 'Order items loading...';
    const isSelected = b.phone === currentPhone;

    return `
      <div class="wa-bill-card" data-phone="${escapeHtml(b.phone)}" style="background:${isSelected ? '#202c33' : '#182229'}; border:1px solid ${isSelected ? '#00a884' : '#2a3942'}; border-radius:10px; padding:10px 12px; cursor:pointer; display:flex; flex-direction:column; gap:6px; transition:border 0.15s, background 0.15s;">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <div style="display:flex; align-items:center; gap:6px;">
            <strong style="color:#00a884; font-size:13px;">#${escapeHtml(b.orderId || 'PENDING')}</strong>
            ${typeBadge}
          </div>
          <div>${statusPill}</div>
        </div>
        <div style="display:flex; justify-content:space-between; align-items:baseline;">
          <div style="font-size:12.5px; font-weight:600; color:#e9edef; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:180px;">${escapeHtml(b.customerName)}</div>
          <div style="font-size:11px; color:#8696a0;">${escapeHtml(b.phone)}</div>
        </div>
        <div style="font-size:11.5px; color:#aebac1; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;" title="${escapeHtml(itemsSummary)}">
          ${escapeHtml(itemsSummary)}
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; padding-top:4px; border-top:1px solid #222d34; margin-top:2px;">
          <div style="font-size:13px; font-weight:800; color:#e9edef;">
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
        }
        resetInChatSearchState({ keepBarClosed: true });
        currentPhone = phone;
        loadConversation(phone, false, { forceScrollBottom: true });
        container.querySelectorAll('.wa-bill-card').forEach(c => {
          c.style.background = c.dataset.phone === phone ? '#202c33' : '#182229';
          c.style.borderColor = c.dataset.phone === phone ? '#00a884' : '#2a3942';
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
        const ok = await showConfirm(
          `Mark paid WhatsApp order #${orderId} as fulfilled / collected?`,
          btn,
          { okLabel: 'Mark Fulfilled', cancelLabel: 'Cancel' }
        );
        if (!ok) return;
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
        if (currentPhone !== phone) {
          renderedChatPhone = null;
          cachedMsgs = [];
          resetTranscriptState();
        }
        resetInChatSearchState({ keepBarClosed: true });
        currentPhone = phone;
        loadConversation(phone, false, { forceScrollBottom: true });
        container.querySelectorAll('.wa-bill-card').forEach(c => {
          c.style.background = c.dataset.phone === phone ? '#202c33' : '#182229';
          c.style.borderColor = c.dataset.phone === phone ? '#00a884' : '#2a3942';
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
    <div style="background:#111b21; border:1px solid #222d34; border-radius:14px; max-width:480px; width:100%; max-height:90vh; display:flex; flex-direction:column; overflow:hidden; box-shadow:0 12px 36px rgba(0,0,0,0.6);">
      <div style="padding:16px 20px; border-bottom:1px solid #222d34; background:#202c33; display:flex; justify-content:space-between; align-items:center;">
        <div style="display:flex; align-items:center; gap:10px;">
          <span class="material-symbols-outlined" style="color:#00a884; font-size:24px;">receipt_long</span>
          <div>
            <h3 style="margin:0; font-size:15px; font-weight:800; color:#e9edef;">WhatsApp AI Channel Z-Report</h3>
            <div style="font-size:11px; color:#8696a0;">Dedicated Online Orders Financial Shift Close</div>
          </div>
        </div>
        <button type="button" id="btn-close-wa-zreport" style="background:none; border:none; color:#8696a0; cursor:pointer; padding:4px;" title="Close">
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
      <div style="background:rgba(0,168,132,0.1); border:1px solid rgba(0,168,132,0.3); border-radius:10px; padding:10px 14px; display:flex; align-items:center; gap:10px; font-size:12px; color:#e9edef;">
        <span class="material-symbols-outlined" style="color:#00a884; font-size:20px;">verified</span>
        <div><strong>Channel Mode:</strong> 100% Direct Bank Transfer. Cash &amp; Physical Card are strictly prohibited (₦0.00).</div>
      </div>

      <!-- Pre-Bill Banking -->
      <div style="background:#182229; border:1px solid #2a3942; border-radius:10px; padding:12px 14px;">
        <div style="font-size:11px; text-transform:uppercase; font-weight:700; color:#8696a0; margin-bottom:4px;">Receiving Bank Account:</div>
        <div style="font-size:13px; font-weight:700; color:#00a884;">${escapeHtml(bankName)} — ${escapeHtml(acctNum)}</div>
        <div style="font-size:11.5px; color:#8696a0;">(${escapeHtml(acctName)})</div>
      </div>

      <!-- Summary Stats -->
      <div style="background:#182229; border:1px solid #2a3942; border-radius:10px; padding:14px; display:flex; flex-direction:column; gap:8px;">
        <div style="display:flex; justify-content:space-between; font-size:12px; color:#8696a0; border-bottom:1px solid #222d34; padding-bottom:6px;">
          <span>Shift Window:</span>
          <span style="color:#e9edef;">${escapeHtml(startTimeStr)} → Now</span>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:#8696a0;">
          <span>Total Online Orders:</span>
          <strong style="color:#e9edef; font-size:13px;">${summary.order_count || 0}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>Restaurant Food Sales:</span>
          <strong style="color:#e9edef;">${formatCurrency(summary.food_sales || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>Bar &amp; Grill Drinks Sales:</span>
          <strong style="color:#e9edef;">${formatCurrency(summary.bar_sales || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>Delivery Fees Collected:</span>
          <strong style="color:#00a884;">+${formatCurrency(summary.delivery_fees || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>Packaging Fees Collected:</span>
          <strong style="color:#00a884;">+${formatCurrency(summary.packaging_fees || 0)}</strong>
        </div>
        ${(summary.other_fees > 0) ? `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>Other Charges / Fees:</span>
          <strong style="color:#00a884;">+${formatCurrency(summary.other_fees)}</strong>
        </div>` : ''}
        ${(summary.tax_total > 0) ? `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>VAT Included:</span>
          <strong style="color:#e9edef;">${formatCurrency(summary.tax_total)}</strong>
        </div>` : ''}
        ${(summary.refunds_total > 0) ? `
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>Gross Transfers Collected:</span>
          <strong style="color:#e9edef;">${formatCurrency(summary.gross_sales || 0)}</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#ea4335;">
          <span>Refunds Issued:</span>
          <strong>-${formatCurrency(summary.refunds_total)}</strong>
        </div>` : ''}
        <div style="height:1px; background:#2a3942; margin:4px 0;"></div>
        <div style="display:flex; justify-content:space-between; font-size:14px; font-weight:800; color:#e9edef;">
          <span>Net Sales Total:</span>
          <span style="color:#00a884; font-size:16px;">${formatCurrency(summary.net_sales || 0)}</span>
        </div>
      </div>

      <!-- Payment Tender Breakdown -->
      <div style="background:#182229; border:1px solid #2a3942; border-radius:10px; padding:12px 14px; display:flex; flex-direction:column; gap:6px;">
        <div style="font-size:11px; text-transform:uppercase; font-weight:700; color:#8696a0; margin-bottom:4px;">Payment Method Tenders:</div>
        <div style="display:flex; justify-content:space-between; font-size:12.5px; color:#d1d7db;">
          <span>Verified Bank Transfers:</span>
          <strong style="color:#00a884;">${formatCurrency(summary.transfers_total || 0)} (100%)</strong>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:#8696a0;">
          <span>Physical Cash Tendered:</span>
          <span>₦0.00 (Disabled)</span>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:#8696a0;">
          <span>Card / POS Machine:</span>
          <span>₦0.00 (Disabled)</span>
        </div>
        <div style="display:flex; justify-content:space-between; font-size:12px; color:#4ade80; margin-top:2px;">
          <span>Drawer Variance:</span>
          <strong>₦0.00 (BALANCED)</strong>
        </div>
      </div>

      <!-- Action Buttons -->
      <div style="display:flex; gap:10px; margin-top:8px;">
        <button type="button" id="btn-print-wa-zreport" style="flex:1; height:42px; background:#202c33; border:1px solid #3b4a54; border-radius:8px; color:#e9edef; font-size:12.5px; font-weight:700; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px; color:#00a884;">print</span> Print Thermal Report
        </button>
        <button type="button" id="btn-archive-wa-zreport" style="flex:1.3; height:42px; background:#00a884; border:none; border-radius:8px; color:#111b21; font-size:12.5px; font-weight:800; display:flex; align-items:center; justify-content:center; gap:6px; cursor:pointer;">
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
    content.innerHTML = `<div style="padding:24px; text-align:center; color:#ea4335;">Failed to load shift summary: ${escapeHtml(err.message || String(err))}</div>`;
  }
}

async function loadConversation(phone, silent = false, options = {}) {
  const msgs = (await aiStore.getMessages(phone)) || [];
  const convos = (await aiStore.getConversations()) || [];
  cachedConvos = convos;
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
    renderStagingPanel(convo);
    if (convo.handling_state === 'AI_HANDLING') {
      document.getElementById('btn-takeover').style.display = 'flex';
      document.getElementById('btn-return-ai').style.display = 'none';
      inputAreaEl.style.display = 'none';
    } else {
      document.getElementById('btn-takeover').style.display = 'none';
      document.getElementById('btn-return-ai').style.display = 'flex';
      inputAreaEl.style.display = 'flex';
    }
  } else {
    if (controlsEl) controlsEl.style.display = 'none';
    if (inputAreaEl) inputAreaEl.style.display = 'none';
    updateHandoverBanner(null);
    renderStagingPanel(null);
  }

  // Prevent background 3-second polling from wiping the DOM while an audio/video
  // element is actively playing (which otherwise cuts off voice notes mid-playback).
  const isMediaPlaying = Array.from(listEl.querySelectorAll('audio, video')).some(el => !el.paused && !el.ended);
  if (silent && isMediaPlaying) {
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

  const nextSig = msgs.map(m => `${m.id || ''}:${m.timestamp || 0}:${m.text || ''}:${m.media_url || ''}`).join('\n');
  if (silent && !isFirstPaint && waInChatSearchOpen && waInChatSearchQuery.trim() && lastRenderedMsgsSig === nextSig) {
    return;
  }
  lastRenderedMsgsSig = nextSig;
  cachedMsgs = msgs;

  renderMessagesDOM({
    listEl,
    phone,
    msgs,
    isFirstPaint,
    incoming,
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
    listEl.innerHTML = '<div style="margin:auto;text-align:center;color:#8696a0;font-size:13px;padding:32px 16px;">No messages in this conversation yet.</div>';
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
    '<span style="background:#182229;color:#8696a0;font-size:12px;font-weight:600;padding:4px 12px;border-radius:8px;box-shadow:0 1px 2px rgba(0,0,0,0.4);letter-spacing:0.3px;">' + label + '</span>' +
    '</div>'
  );

  // Build message list with WhatsApp-style date separators between days.
  let lastDayKey = null;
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
    const mine = !!m.is_from_me;
    const bubbleBg = mine ? '#005c4b' : '#202c33';
    const bubbleRadius = mine ? '8px 8px 2px 8px' : '8px 8px 8px 2px';
    const timeStr = fmtTime(m.timestamp);
    const msgId = String(m.id || '').replace(/"/g, '&quot;');
    const isNew = msgId && highlightedMsgIds.has(msgId);
    const deleteBtn = msgId
      ? ('<button class="ai-msg-delete" data-msg-id="' + msgId + '" title="Delete this message from the POS transcript"' +
        ' style="align-self:' + (mine ? 'flex-end' : 'flex-start') + ';margin-top:2px;display:flex;align-items:center;gap:3px;background:none;border:none;color:#8696a0;font-size:10.5px;cursor:pointer;padding:2px 4px;opacity:0.55;font-family:inherit;">' +
        '<span class="material-symbols-outlined" style="font-size:13px;">delete</span> Delete</button>')
      : '';
    let mediaPreviewHtml = '';
    if (m.media_url) {
      // Relative paths (e.g. /media/receipts/...) must be prefixed with the
      // API server origin so they resolve correctly from any page origin.
      const rawUrl = m.media_url.startsWith('http') ? m.media_url : (apiOrigin() + m.media_url);
      const url = escapeHtml(rawUrl);
      const u = m.media_url.toLowerCase();
      const isAudio = u.includes('/audio_') || u.endsWith('.ogg') || u.endsWith('.opus') || u.endsWith('.mp3') || u.endsWith('.wav') || u.endsWith('.m4a') || u.endsWith('.webm') && !u.includes('/video_');
      const isVideo = u.endsWith('.mp4') || u.endsWith('.mov') || u.endsWith('.m4v') || u.endsWith('.ogv') || u.endsWith('.webm') && u.includes('/video_');
      const isDoc = u.includes('/doc_') || u.endsWith('.pdf') || u.endsWith('.doc') || u.endsWith('.docx') || u.endsWith('.txt') || u.endsWith('.csv');

      // Every media element gets a visible fallback. A file that WhatsApp
      // accepted but the browser cannot play (old WebM codec, HEIC on Windows)
      // must still be openable instead of leaving an empty bubble.
      const fallbackLink = '<a href="' + url + '" target="_blank" rel="noopener" style="display:none;align-items:center;gap:6px;padding:6px 10px;background:rgba(0,0,0,0.22);border-radius:8px;color:#53bdeb;font-size:12px;text-decoration:none;">' +
        '<span class="material-symbols-outlined" style="font-size:16px;">open_in_new</span> Open attachment</a>';

      if (isAudio) {
        const knownSec = getKnownVoiceDuration(rawUrl);
        const durLabel = knownSec > 0 ? formatVoiceDuration(knownSec) : '0:01';
        mediaPreviewHtml = '<div class="ai-voice-note-pill" onclick="event.stopPropagation();" style="margin-bottom:6px;display:flex;align-items:center;gap:8px;padding:6px 10px;background:rgba(0,0,0,0.22);border-radius:18px;min-width:230px;">' +
          '<span class="material-symbols-outlined" style="font-size:20px;color:#00a884;">mic</span>' +
          '<span class="ai-voice-duration" style="font-size:11px;font-weight:700;color:#e9edef;background:rgba(0,168,132,0.22);border:1px solid rgba(0,168,132,0.45);padding:2px 7px;border-radius:99px;font-family:var(--font-mono, monospace);letter-spacing:0.02em;flex-shrink:0;">' + durLabel + '</span>' +
          '<audio class="ai-voice-audio" controls preload="metadata" style="height:32px;max-width:210px;outline:none;" src="' + url + '" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\';"></audio>' +
          fallbackLink +
          '</div>';
      } else if (isVideo) {
        mediaPreviewHtml = '<div onclick="event.stopPropagation();" style="margin-bottom:6px;">' +
          '<video controls preload="metadata" style="max-width:260px;max-height:220px;border-radius:6px;display:block;" src="' + url + '" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\';"></video>' +
          fallbackLink +
          '</div>';
      } else if (isDoc) {
        mediaPreviewHtml = '<a href="' + url + '" target="_blank" download style="display:flex;align-items:center;gap:10px;padding:8px 12px;background:rgba(0,0,0,0.25);border-radius:8px;text-decoration:none;color:#e9edef;margin-bottom:6px;border:1px solid rgba(255,255,255,0.12);">' +
          '<span class="material-symbols-outlined" style="font-size:24px;color:#f87171;">description</span>' +
          '<div style="display:flex;flex-direction:column;overflow:hidden;">' +
          '<span style="font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">Document (PDF/File)</span>' +
          '<span style="font-size:10.5px;color:#8696a0;">Click to view / download</span>' +
          '</div>' +
          '</a>';
      } else {
        mediaPreviewHtml = '<div style="margin-bottom:6px;cursor:pointer;" onclick="openReceiptLightbox(\'' + url + '\')">' +
          '<img src="' + url + '" alt="Media" style="max-width:240px;max-height:240px;border-radius:6px;display:block;border:1px solid rgba(255,255,255,0.15);object-fit:cover;" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\';" />' +
          fallbackLink +
          '</div>';
      }
    }

    const rawText = String(m.text || '').trim();
    const isTagOnly = isTagOnlyMessageText(rawText, !!m.media_url);
    let textHtml = '';
    if (m.media_url) {
      if (!isTagOnly && rawText !== '') {
        textHtml = '<span>' + buildHighlightedMessageHtml(rawText, activeQuery, waInChatMatchIndex, hitCounter) + '</span>';
      }
    } else {
      textHtml = '<span>' + buildHighlightedMessageHtml(rawText, activeQuery, waInChatMatchIndex, hitCounter) + '</span>';
    }

    msgParts.push(
      '<div class="ai-msg-wrap' + (isNew ? ' ai-msg-wrap--unseen' : '') + '" data-msg-id="' + msgId + '"' +
      ' style="align-self:' + (mine ? 'flex-end' : 'flex-start') + ';max-width:72%;display:flex;flex-direction:column;position:relative;">' +
      '<div class="ai-bubble"' +
      ' style="padding:6px 12px 6px 12px;background:' + bubbleBg + ';color:#e9edef;border-radius:' + bubbleRadius + ';box-shadow:0 1px 1px rgba(0,0,0,0.25);white-space:pre-wrap;word-break:break-word;font-size:14px;line-height:1.35;display:inline-block;cursor:pointer;"' +
      ' title="Click to reply">' +
      mediaPreviewHtml +
      textHtml +
      '<span style="font-size:10.5px;color:' + (mine ? 'rgba(233,237,239,0.65)' : '#8696a0') + ';margin-left:8px;display:inline-flex;align-items:center;gap:3px;float:right;margin-top:4px;">' +
      timeStr +
      (mine ? '<span class="material-symbols-outlined" style="font-size:14px;color:#53bdeb;">done_all</span>' : '') +
      '</span>' +
      '</div>' +
      deleteBtn +
      '</div>'
    );
  }
  listEl.innerHTML = msgParts.join('');
  hydrateVoiceNotes(listEl);

  // Bind click-to-reply on bubbles
  listEl.querySelectorAll('.ai-bubble').forEach(bubble => {
    bubble.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('audio, video, a, button, .ai-voice-note-pill')) {
        return;
      }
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
let isReceiptCardMinimized = false;
let pendingExtraCharges = [];
let pendingOrderItems = [];
let isEditingCharges = false;
let activeStagedPhone = null;
let activeStagedOrderId = null;
let activeStagedItemsSig = null;
let deliveryPresetAutoAppliedKey = null;
let isEditingDeliveryAddress = false;
let activeDeliveryAddressOrder = null;

function isDeliveryStaged(staged) {
  if (!staged) return false;
  return String(staged.order_type || '').toUpperCase() === 'DELIVERY' ||
    String(staged.table_label || '').toLowerCase().startsWith('delivery:');
}

function deliveryAddressForStaged(staged) {
  if (!staged) return '';
  const label = String(staged.table_label || staged.table || '');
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

function renderDeliveryAddressSection(staged, delivery) {
  if (!delivery) return '';
  const address = deliveryAddressForStaged(staged);
  if (isEditingDeliveryAddress) {
    const parts = splitDeliveryAddress(address);
    return `
      <div style="display:flex;flex-direction:column;gap:6px;background:#202c33;border:1px solid #3b4a54;border-radius:8px;padding:10px 12px;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
          <div style="display:flex;flex-direction:column;gap:4px;">
            <div style="font-size:11.5px;color:#8696a0;font-weight:600;">Customer name</div>
            <input id="ai-delivery-name-input" type="text" value="${escapeHtml(parts.customerName)}" placeholder="e.g. Chinedu Okafor" style="height:32px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12px;outline:none;" />
          </div>
          <div style="display:flex;flex-direction:column;gap:4px;">
            <div style="font-size:11.5px;color:#8696a0;font-weight:600;">Phone number (for rider)</div>
            <input id="ai-delivery-phone-input" type="text" value="${escapeHtml(parts.customerPhone)}" placeholder="e.g. 08031234567" style="height:32px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12px;outline:none;" />
          </div>
        </div>
        <div style="font-size:11.5px;color:#8696a0;font-weight:600;">Delivery address (house/plot no, street, area)</div>
        <input id="ai-delivery-address-input" type="text" value="${escapeHtml(parts.base)}" placeholder="e.g. 12B Admiralty Way, Lekki Phase 1" style="height:32px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12px;outline:none;" />
        <div style="font-size:11.5px;color:#8696a0;font-weight:600;">Nearest landmark / delivery note</div>
        <input id="ai-delivery-landmark-input" type="text" value="${escapeHtml(parts.landmark)}" placeholder="e.g. Beside GTBank" style="height:32px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12px;outline:none;" />
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button type="button" id="ai-cancel-delivery-address" style="height:30px;padding:0 10px;background:#202c33;border:1px solid #3b4a54;border-radius:6px;color:#8696a0;font-size:11.5px;font-weight:600;cursor:pointer;">Cancel</button>
          <button type="button" id="ai-save-delivery-address" style="height:30px;padding:0 12px;background:#00a884;border:none;border-radius:6px;color:#111b21;font-size:11.5px;font-weight:700;cursor:pointer;">Save Details</button>
        </div>
      </div>
    `;
  }
  return `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;background:#202c33;border:1px solid #3b4a54;border-radius:8px;padding:9px 12px;">
      <div style="display:flex;flex-direction:column;gap:2px;min-width:0;">
        <span style="font-size:11px;color:#8696a0;font-weight:600;">📍 Delivery details</span>
        <span style="font-size:12px;color:#e9edef;line-height:1.35;">${escapeHtml(address || 'Not provided')}</span>
      </div>
      <button type="button" id="ai-edit-delivery-address" style="flex-shrink:0;height:28px;padding:0 9px;background:#202c33;border:1px solid #3b4a54;border-radius:6px;color:#53bdeb;font-size:11px;font-weight:700;cursor:pointer;">Edit</button>
    </div>
  `;
}

function bindDeliveryAddressEditor(panel, convo, staged) {
  const editBtn = panel.querySelector('#ai-edit-delivery-address');
  if (editBtn) {
    editBtn.addEventListener('click', () => {
      isEditingDeliveryAddress = true;
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const cancelBtn = panel.querySelector('#ai-cancel-delivery-address');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => {
      isEditingDeliveryAddress = false;
      panel.dataset.view = '';
      renderStagingPanel(convo);
    });
  }

  const saveBtn = panel.querySelector('#ai-save-delivery-address');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const nameEl = panel.querySelector('#ai-delivery-name-input');
      const phoneEl = panel.querySelector('#ai-delivery-phone-input');
      const addressEl = panel.querySelector('#ai-delivery-address-input');
      const landmarkEl = panel.querySelector('#ai-delivery-landmark-input');
      const customerName = (nameEl?.value || '').trim();
      const customerPhone = (phoneEl?.value || '').trim();
      const address = (addressEl?.value || '').trim();
      const landmark = (landmarkEl?.value || '').trim();
      if (address.split(/\s+/).filter(Boolean).length < 3) {
        showToast('Enter the full address: house/plot number, street and area.', 'warning');
        return;
      }
      if (!landmark) {
        showToast('Add the nearest landmark so the rider can find the address.', 'warning');
        return;
      }

      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving...';
      try {
        await aiStore.updateDeliveryAddress(convo.phone, address, landmark, false, customerName, customerPhone);
        isEditingDeliveryAddress = false;
        showToast('Delivery details updated.', 'success');
        await loadConversation(convo.phone);
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to update delivery details', 'error');
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Details';
      }
    });
  }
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
  const address = deliveryAddressForStaged(staged);

  let text = `*UJ KITCHEN AND BAR - ORDER BILL*\n`;
  text += `--------------------------------\n`;
  if (delivery) {
    text += `Order: #${staged.order_id || ''}\n`;
    text += `Delivery Address: ${address || 'To be confirmed'}\n`;
  } else {
    text += `Order: #${staged.order_id || ''} (${staged.table_label || staged.table || staged.order_type || 'On-site'})\n`;
  }
  text += `--------------------------------\n`;
  text += `Items Ordered:\n`;
  items.forEach(it => {
    const price = Number(it.unit_price || it.price || 0);
    const qty = Number(it.quantity || 1);
    text += `• ${qty}x ${it.name} - ${formatCurrency(price * qty)}\n`;
  });
  text += `--------------------------------\n`;
  text += `Subtotal: ${formatCurrency(subtotal)}\n`;
  if (tax > 0) {
    text += `Tax (${Math.round(taxRate * 100)}%): ${formatCurrency(tax)}\n`;
  }
  charges.forEach(ch => {
    text += `${extraChargeLabel(ch)}: ${formatCurrency(extraChargeValue(ch, subtotal))}\n`;
  });
  text += `--------------------------------\n`;
  text += `*TOTAL AMOUNT TO PAY: ${formatCurrency(total)}*\n`;
  text += `--------------------------------\n\n`;
  const { bankName, accountName, accountNumber } = resolveEffectiveWhatsAppBank();
  if (accountNumber) {
    text += `*BANK PAYMENT DETAILS:*\n`;
    if (bankName) text += `Bank: ${bankName}\n`;
    if (accountName) text += `Account name: ${accountName}\n`;
    text += `Account number: ${accountNumber}\n\n`;
  }
  text += `📸 *Please make a bank transfer of ${formatCurrency(total)} and reply with your payment receipt screenshot here.*\n\n`;
  if (delivery) {
    text += `_Your order will not be prepared or dispatched until your bank transfer is confirmed. Cash on delivery is not available._`;
  } else {
    text += `_Your order will not be sent to the kitchen until your bank transfer is confirmed. Cash and ATM card payments are not accepted for WhatsApp orders._`;
  }
  return text;
}

function renderStagingPanel(convo) {
  const panel = document.getElementById('ai-chat-staging-panel');
  if (!panel) return;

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
    panel.style.display = 'none';
    panel.innerHTML = '';
    panel.dataset.view = '';
    isEditingCharges = false;
    isEditingDeliveryAddress = false;
    activeStagedOrderId = null;
    activeStagedItemsSig = null;
    return;
  }

  const incomingItemsSig = JSON.stringify((staged.items || []).map(it => `${it.item_id || it.id || it.name}:${it.quantity}:${it.unit_price || it.price || 0}`));

  // If switched to a different customer chat or a new staged order on the same chat, reset editing state
  if (activeStagedPhone !== convo.phone || activeStagedOrderId !== convo.staged_order_id) {
    activeStagedPhone = convo.phone;
    activeStagedOrderId = convo.staged_order_id;
    activeStagedItemsSig = incomingItemsSig;
    isEditingCharges = false;
    pendingExtraCharges = [];
    pendingOrderItems = [];
    isEditingDeliveryAddress = false;
    activeDeliveryAddressOrder = null;
    panel.dataset.view = '';
  } else if (activeStagedItemsSig !== incomingItemsSig && !isEditingCharges) {
    activeStagedItemsSig = incomingItemsSig;
    pendingOrderItems = [];
    panel.dataset.view = '';
  }

  panel.style.display = 'block';

  if (deliveryConfirmed) {
    // The notes carry the rider, so they are part of the identity of this
    // view: sending rider details must redraw the panel, not be swallowed by
    // the early return that keeps staff from losing their place.
    const deliveryViewKey = `${staged.order_id || ''}|${staged.server_notes || ''}`;
    if (panel.dataset.view === 'delivery_confirmed' &&
      activeDeliveryAddressOrder === deliveryViewKey) {
      return;
    }
    panel.dataset.view = 'delivery_confirmed';
    activeDeliveryAddressOrder = deliveryViewKey;
    renderDeliveryConfirmedView(panel, convo);
    return;
  }

  if (convo.order_stage === 'PAYMENT_SUBMITTED') {
    isEditingCharges = false;
    panel.dataset.view = 'payment_submitted';
    renderPaymentSubmittedView(panel, convo);
  } else if (isEditingCharges || convo.order_stage === 'AWAITING_CHARGES') {
    // If the editor is already displayed, DO NOT destroy innerHTML while staff is typing
    if (panel.dataset.view === 'awaiting_charges') {
      return;
    }
    panel.dataset.view = 'awaiting_charges';
    renderAwaitingChargesView(panel, convo);
  } else if (convo.order_stage === 'AWAITING_PAYMENT') {
    if (panel.dataset.view === 'awaiting_payment') {
      return;
    }
    panel.dataset.view = 'awaiting_payment';
    renderAwaitingPaymentView(panel, convo);
  }
}

function renderAwaitingChargesView(panel, convo) {
  panel.dataset.view = 'awaiting_charges';
  const staged = convo.staged_order || {};
  const delivery = isDeliveryStaged(staged);
  const workspaceId = convo.workspace_id || staged.workspace_id || null;
  const chargesConfig = settingsStore.getExtraChargesConfig(workspaceId);
  const configuredPresets = Array.isArray(chargesConfig.presets) ? chargesConfig.presets : [];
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
  const tableLabel = staged.table_label || staged.table || 'On-site';
  const isReEdit = (convo.order_stage === 'AWAITING_PAYMENT');

  const itemsHtml = items.map((it, idx) => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 0;border-bottom:1px solid #2a3942;font-size:12px;color:#d1d7db;">
      <div style="display:flex;align-items:center;gap:6px;">
        <span style="font-weight:700;color:#00a884;">${it.quantity}x</span>
        <span>${escapeHtml(it.name)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px;">
        <span style="font-weight:600;">${formatCurrency((Number(it.unit_price || it.price || 0)) * (Number(it.quantity) || 1))}</span>
        <div style="display:inline-flex;align-items:center;gap:3px;">
          <button type="button" class="btn-item-qty-minus" data-idx="${idx}" style="background:#2a3942;border:1px solid #3b4a54;color:#e9edef;width:22px;height:22px;border-radius:4px;font-size:12px;font-weight:bold;cursor:pointer;display:flex;align-items:center;justify-content:center;">-</button>
          <button type="button" class="btn-item-qty-plus" data-idx="${idx}" style="background:#2a3942;border:1px solid #3b4a54;color:#e9edef;width:22px;height:22px;border-radius:4px;font-size:12px;font-weight:bold;cursor:pointer;display:flex;align-items:center;justify-content:center;">+</button>
          <button type="button" class="btn-item-remove" data-idx="${idx}" style="background:none;border:none;color:#EA4335;font-size:15px;cursor:pointer;padding:0 4px;margin-left:2px;" title="Remove item">✕</button>
        </div>
      </div>
    </div>
  `).join('');

  const chargesChips = pendingExtraCharges.map((ch, idx) => `
    <span style="display:inline-flex;align-items:center;gap:4px;background:#2a3942;border:1px solid #00a884;color:#e9edef;font-size:11.5px;padding:2px 8px;border-radius:12px;">
      <span>${escapeHtml(extraChargeLabel(ch))} (+${formatCurrency(extraChargeValue(ch, subtotal))})</span>
      <button type="button" class="btn-remove-charge" data-idx="${idx}" style="background:none;border:none;color:#8696a0;cursor:pointer;font-size:14px;padding:0;line-height:1;">✕</button>
    </span>
  `).join('');

  const quickPresetButtons = quickPresets.map(p => {
    const type = String(p.type || 'fixed').toLowerCase();
    const isPercent = type === 'percent' || type === 'percentage';
    const valueLabel = isPercent ? `${Number(p.amount || 0)}%` : formatCurrency(Number(p.amount || 0));
    const isDefault = delivery && p.id && deliveryPreset && p.id === deliveryPreset.id;
    return `<button type="button" class="btn-extra-preset" data-id="${escapeHtml(p.id || '')}" data-name="${escapeHtml(p.name || '')}" data-amount="${Number(p.amount || 0)}" data-type="${escapeHtml(type)}" style="background:${isDefault ? '#173d36' : '#202c33'};border:1px solid ${isDefault ? '#00a884' : '#3b4a54'};color:#e9edef;border-radius:6px;font-size:11px;padding:3px 8px;cursor:pointer;">+${valueLabel} ${escapeHtml(p.name || '')}${isDefault ? ' • default' : ''}</button>`;
  }).join('');

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="material-symbols-outlined" style="color:#F59E0B;font-size:20px;">receipt_long</span>
          <span style="color:#e9edef;font-weight:700;font-size:14px;">${isReEdit ? 'Edit Order & Extra Charges' : 'Add Extra Charges & Send Bill'}</span>
          <span style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(245,158,11,0.2);color:#F59E0B;font-weight:600;">${escapeHtml(tableLabel)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <span style="font-size:12px;color:#8696a0;">Order #${escapeHtml(staged.order_id || '')}</span>
          ${isReEdit ? `
            <button type="button" id="btn-cancel-edit-charges" style="background:#202c33;border:1px solid #3b4a54;color:#8696a0;font-size:11.5px;padding:3px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;">
              <span class="material-symbols-outlined" style="font-size:14px;">close</span> Close
            </button>
          ` : ''}
        </div>
      </div>

      ${renderDeliveryAddressSection(staged, delivery)}

      <div style="background:#202c33;border-radius:8px;padding:10px 12px;position:relative;">
        <div style="max-height:120px;overflow-y:auto;padding-right:2px;">
          ${itemsHtml || '<div style="color:#8696a0;font-size:12px;">No items on this order. Add an item below.</div>'}
        </div>
        <div style="display:flex;gap:6px;align-items:center;margin-top:6px;padding-top:6px;border-top:1px dashed #3b4a54;position:relative;">
          <div style="flex:2;position:relative;">
            <input type="text" id="input-add-item-name" autocomplete="off" placeholder="Add food / drink to bill" style="width:100%;box-sizing:border-box;height:30px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 8px;color:#e9edef;font-size:12px;outline:none;" />
            <div id="item-autocomplete-dropdown" style="display:none;position:absolute;top:calc(100% + 4px);left:0;width:100%;min-width:240px;max-height:190px;overflow-y:auto;background:#111b21;border:1px solid #00a884;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.85);z-index:9999;padding:2px 0;"></div>
          </div>
          <input type="number" id="input-add-item-qty" value="1" min="1" placeholder="Qty" style="width:50px;height:30px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 6px;color:#e9edef;font-size:12px;text-align:center;outline:none;" />
          <input type="number" id="input-add-item-price" placeholder="Price (₦)" style="flex:1;height:30px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 8px;color:#e9edef;font-size:12px;outline:none;" />
          <button type="button" id="btn-add-order-item" style="height:30px;padding:0 10px;background:#202c33;border:1px solid #00a884;border-radius:6px;color:#00a884;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap;">+ Add Item</button>
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:8px;padding-top:6px;border-top:1px solid #2a3942;font-size:12.5px;font-weight:600;color:#e9edef;">
          <span>Subtotal:</span>
          <span>${formatCurrency(subtotal)}</span>
        </div>
        ${tax > 0 ? `
          <div style="display:flex;justify-content:space-between;margin-top:4px;font-size:12px;color:#8696a0;">
            <span>Tax (${Math.round(taxRate * 100)}%):</span>
            <span>${formatCurrency(tax)}</span>
          </div>
        ` : ''}
      </div>

      <div style="display:flex;flex-direction:column;gap:6px;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
          <span style="font-size:11.5px;color:#8696a0;">Quick Add:</span>
          ${quickPresetButtons}
        </div>

        <div style="display:flex;gap:8px;align-items:center;margin-top:2px;">
          <input type="text" id="input-charge-name" placeholder="Custom charge name" style="flex:2;height:32px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12px;outline:none;" />
          <input type="number" id="input-charge-amount" placeholder="Amount (₦)" style="flex:1;height:32px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12px;outline:none;" />
          <button type="button" id="btn-add-charge" style="height:32px;padding:0 12px;background:#3b4a54;border:none;border-radius:6px;color:#e9edef;font-size:12px;font-weight:600;cursor:pointer;">+ Add</button>
        </div>

        ${chargesChips ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:2px;">${chargesChips}</div>` : ''}
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;padding-top:8px;border-top:1px solid #2a3942;margin-top:2px;flex-wrap:wrap;gap:8px;">
        <div>
          <span style="font-size:12px;color:#8696a0;">Final Total: </span>
          <strong style="font-size:16px;color:#00a884;">${formatCurrency(total)}</strong>
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="btn-copy-charges-bill" style="height:36px;padding:0 12px;background:#202c33;border:1px solid #3b4a54;border-radius:8px;color:#e9edef;font-size:12.5px;font-weight:600;display:flex;align-items:center;gap:5px;cursor:pointer;" title="Copy complete bill breakdown to clipboard">
            <span class="material-symbols-outlined" style="font-size:17px;color:#8696a0;">content_copy</span>
            Copy Bill
          </button>
          <button type="button" id="btn-send-final-bill" style="height:36px;padding:0 16px;background:#00a884;border:none;border-radius:8px;color:#111b21;font-size:13px;font-weight:700;display:flex;align-items:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:18px;">send</span>
            Send Bill to Customer
          </button>
        </div>
      </div>
    </div>
  `;

  bindDeliveryAddressEditor(panel, convo, staged);

  const btnCancel = panel.querySelector('#btn-cancel-edit-charges');
  if (btnCancel) {
    btnCancel.addEventListener('click', () => {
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
      const idx = Number(btn.dataset.idx);
      pendingOrderItems[idx].quantity = (Number(pendingOrderItems[idx].quantity) || 1) + 1;
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  });

  panel.querySelectorAll('.btn-item-remove').forEach(btn => {
    btn.addEventListener('click', () => {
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
      inventoryStore.syncWithBackend?.().catch?.(() => {});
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
          row.style.background = '#2a3942';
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
          <div class="menu-suggest-row" data-idx="${idx}" style="padding:7px 10px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #202c33;font-size:12px;background:${idx === 0 ? '#2a3942' : 'transparent'};transition:background 0.1s;">
            <div style="display:flex;align-items:center;gap:7px;min-width:0;">
              <span class="material-symbols-outlined" style="font-size:15px;color:#00a884;flex-shrink:0;">restaurant_menu</span>
              <span style="color:#e9edef;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(item.name)}</span>
            </div>
            <span style="color:#00a884;font-weight:700;font-size:12px;margin-left:8px;flex-shrink:0;">${formatCurrency(price)}</span>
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

    const onDocClick = (e) => {
      if (!panel.contains(e.target)) {
        hideDropdown();
      } else if (!nameInput.contains(e.target) && !autoDropdown.contains(e.target)) {
        hideDropdown();
      }
    };
    document.addEventListener('click', onDocClick);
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

  panel.querySelectorAll('.btn-extra-preset').forEach(btn => {
    btn.addEventListener('click', () => {
      const name = (btn.dataset.name || '').trim();
      const type = btn.dataset.type || 'fixed';
      const amount = Number(btn.dataset.amount || 0);
      if (!name) return;
      if (pendingExtraCharges.some(ch => String(ch.name || '').toLowerCase() === name.toLowerCase())) {
        showToast(`${name} is already on this bill.`, 'info');
        return;
      }
      pendingExtraCharges.push({ id: btn.dataset.id || '', name, type, amount });
      panel.dataset.view = '';
      renderAwaitingChargesView(panel, convo);
    });
  });

  panel.querySelectorAll('.btn-remove-charge').forEach(btn => {
    btn.addEventListener('click', () => {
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
      btnSend.disabled = true;
      btnSend.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Sending...';

      let requestCompleted = false;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 12000);

      try {
        const res = await aiStore.addCharges(convo.phone, pendingExtraCharges, {
          items: pendingOrderItems,
          signal: controller.signal
        });
        clearTimeout(timeoutId);
        requestCompleted = true;

        isEditingCharges = false;
        panel.dataset.view = 'awaiting_payment';

        if (res && res.delivered === false) {
          showToast(res.warning || 'Bill saved! WhatsApp is not connected. Reconnect WhatsApp or copy bill.', 'warning', 6000);
        } else {
          showToast('Final bill sent to customer on WhatsApp!', 'success');
        }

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

        await loadConversation(convo.phone, true);
        loadConversations();
      } catch (err) {
        clearTimeout(timeoutId);
        const isTimeout = err.name === 'AbortError' || (err.message && err.message.includes('abort'));

        try {
          const freshConvos = await aiStore.getConversations();
          const fresh = freshConvos && freshConvos.find(c => c.phone === convo.phone);
          if (fresh && (fresh.order_stage === 'AWAITING_PAYMENT' || fresh.order_stage === 'PAYMENT_SUBMITTED')) {
            requestCompleted = true;
            isEditingCharges = false;
            pendingExtraCharges = [];
            pendingOrderItems = [];
            panel.dataset.view = 'awaiting_payment';
            showToast('Bill saved and order stage updated! You can resend via WhatsApp or copy text.', 'info', 6000);
            renderAwaitingPaymentView(panel, fresh);
            await loadConversation(convo.phone, true);
            return;
          }
        } catch (_) { }

        const errMsg = isTimeout
          ? 'Delivery timed out. Please verify WhatsApp connection or copy bill text.'
          : (err?.message || 'Failed to send bill');
        showToast(errMsg, 'error', 6000);

        btnSend.disabled = false;
        btnSend.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">send</span> Send Bill to Customer';
      } finally {
        clearTimeout(timeoutId);
        if (panel.dataset.view === 'awaiting_charges' && !requestCompleted) {
          btnSend.disabled = false;
          btnSend.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">send</span> Send Bill to Customer';
        }
      }
    });
  }
}

function renderPaymentSubmittedView(panel, convo) {
  panel.dataset.view = 'payment_submitted';
  const staged = convo.staged_order || {};
  const delivery = isDeliveryStaged(staged);
  const total = Number(staged.total || 0);
  const receiptUrl = convo.receipt_url || '';
  const orderLabel = staged.table_label || staged.order_type || `Order #${staged.order_id || ''}`;

  if (isReceiptCardMinimized) {
    panel.innerHTML = `
      <div style="padding:10px 18px;display:flex;justify-content:space-between;align-items:center;background:rgba(0,168,132,0.12);cursor:pointer;" id="minimized-receipt-pill">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="material-symbols-outlined" style="color:#00a884;font-size:20px;">receipt</span>
          <span style="font-size:13px;color:#e9edef;font-weight:600;">1 Payment Receipt to Verify • Expected: ${formatCurrency(total)}</span>
        </div>
        <button id="btn-expand-receipt-pill" style="background:none;border:none;color:#00a884;font-size:12px;font-weight:700;display:flex;align-items:center;gap:4px;cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:16px;">expand_less</span> Expand
        </button>
      </div>
    `;
    const pill = panel.querySelector('#minimized-receipt-pill');
    if (pill) {
      pill.addEventListener('click', () => {
        isReceiptCardMinimized = false;
        renderPaymentSubmittedView(panel, convo);
      });
    }
    return;
  }

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="material-symbols-outlined" style="color:#00a884;font-size:22px;">verified</span>
          <span style="color:#e9edef;font-weight:700;font-size:14px;">Payment Receipt Verification</span>
        </div>
        <button type="button" id="btn-minimize-receipt" style="background:none;border:none;color:#8696a0;font-size:12px;cursor:pointer;display:flex;align-items:center;gap:4px;font-family:inherit;">
          <span class="material-symbols-outlined" style="font-size:16px;">expand_more</span> Minimize
        </button>
      </div>

      ${renderDeliveryAddressSection(staged, delivery)}

      <div style="display:flex;gap:16px;align-items:center;background:#202c33;padding:12px;border-radius:8px;">
        <div style="position:relative;cursor:pointer;flex-shrink:0;" id="receipt-preview-thumb">
          <img src="${escapeHtml(receiptUrl)}" alt="Payment Receipt" style="width:100px;height:100px;object-fit:cover;border-radius:8px;border:2px solid #00a884;" onerror="this.style.display='none';this.nextElementSibling.style.display='flex';" />
          <a href="${escapeHtml(receiptUrl)}" target="_blank" rel="noopener" style="display:none;width:100px;height:100px;align-items:center;justify-content:center;border-radius:8px;border:2px solid #3b4a54;color:#53bdeb;font-size:11px;text-decoration:none;text-align:center;">Open receipt</a>
          <span style="position:absolute;bottom:4px;right:4px;background:rgba(0,0,0,0.75);color:#fff;border-radius:4px;padding:2px 5px;font-size:10px;display:flex;align-items:center;gap:2px;">
            <span class="material-symbols-outlined" style="font-size:12px;">zoom_in</span> View
          </span>
        </div>
        <div style="flex:1;display:flex;flex-direction:column;gap:4px;">
          <div style="font-size:12px;color:#8696a0;">Payment receipt uploaded</div>
          <div style="font-size:13px;color:#e9edef;">Order: <strong>${escapeHtml(orderLabel)}</strong></div>
          <div style="font-size:14px;margin-top:2px;">Expected Amount: <strong style="color:#00a884;font-size:16px;">${formatCurrency(total)}</strong></div>
        </div>
      </div>

      <div style="display:flex;gap:10px;margin-top:4px;">
        <button type="button" id="btn-cancel-submitted-order" style="height:40px;padding:0 14px;background:#202c33;border:1px solid #ea4335;border-radius:8px;color:#ea4335;font-weight:700;font-size:12.5px;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;">cancel</span>
          Cancel Order
        </button>
        <button type="button" id="btn-reject-payment" style="flex:1;height:40px;background:#EA4335;border:none;border-radius:8px;color:#fff;font-weight:800;font-size:13px;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;font-weight:800;">close</span>
          Payment Not Confirmed
        </button>
        <button type="button" id="btn-confirm-payment" style="flex:1.2;height:40px;background:#00a884;border:none;border-radius:8px;color:#111b21;font-weight:800;font-size:13px;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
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
      cancelStagedOrActiveOrder(convo, staged);
    });
  }

  const btnMin = panel.querySelector('#btn-minimize-receipt');
  if (btnMin) {
    btnMin.addEventListener('click', () => {
      isReceiptCardMinimized = true;
      renderPaymentSubmittedView(panel, convo);
    });
  }

  const thumb = panel.querySelector('#receipt-preview-thumb');
  if (thumb && receiptUrl) {
    thumb.addEventListener('click', () => openReceiptLightbox(receiptUrl));
  }

  const btnConf = panel.querySelector('#btn-confirm-payment');
  if (btnConf) {
    btnConf.addEventListener('click', async () => {
      btnConf.disabled = true;
      btnConf.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Confirming...';
      try {
        await aiStore.confirmPayment(convo.phone, 'WhatsApp Transfer');
        showToast(delivery
          ? 'Payment confirmed! Order is being prepared for dispatch.'
          : 'Payment confirmed! Order sent to kitchen & active bills.', 'success');
        panel.dataset.view = '';
        await loadConversation(convo.phone);
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to confirm payment', 'error');
      } finally {
        if (btnConf) {
          btnConf.disabled = false;
          btnConf.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;font-weight:800;">check_circle</span> Payment Confirmed';
        }
      }
    });
  }

  const btnRej = panel.querySelector('#btn-reject-payment');
  if (btnRej) {
    btnRej.addEventListener('click', async () => {
      btnRej.disabled = true;
      btnRej.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Rejecting...';
      try {
        await aiStore.rejectPayment(convo.phone);
        showToast('Payment rejected. Customer prompted to retry.', 'info');
        panel.dataset.view = '';
        await loadConversation(convo.phone);
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to reject payment', 'error');
      } finally {
        if (btnRej) {
          btnRej.disabled = false;
          btnRej.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;font-weight:800;">cancel</span> Payment Not Confirmed';
        }
      }
    });
  }
}

function renderAwaitingPaymentView(panel, convo) {
  panel.dataset.view = 'awaiting_payment';
  const staged = convo.staged_order || {};
  const delivery = isDeliveryStaged(staged);
  const total = Number(staged.total || 0);
  const extraCharges = staged.extra_charges || [];
  const tableLabel = staged.table_label || staged.order_type || `Order #${staged.order_id || ''}`;

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;background:#182229;border-bottom:1px solid #2a3942;">
      <div style="display:flex;justify-content:space-between;align-items:center;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="material-symbols-outlined" style="color:#00a884;font-size:22px;">hourglass_top</span>
          <span style="color:#e9edef;font-weight:700;font-size:14px;">Bill Sent • Awaiting Payment Receipt</span>
          <span style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(0,168,132,0.2);color:#00a884;font-weight:600;">${escapeHtml(tableLabel)}</span>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          <button type="button" id="btn-re-edit-charges" style="background:#202c33;border:1px solid #3b4a54;color:#e9edef;font-size:11.5px;padding:4px 10px;border-radius:6px;cursor:pointer;display:flex;align-items:center;gap:4px;">
            <span class="material-symbols-outlined" style="font-size:14px;">edit</span> Edit Charges
          </button>
        </div>
      </div>

      ${renderDeliveryAddressSection(staged, delivery)}

      <div style="display:flex;justify-content:space-between;align-items:center;background:#202c33;padding:10px 14px;border-radius:8px;">
        <div style="font-size:12.5px;color:#d1d7db;">
          <span>Total Payable: </span>
          <strong style="color:#00a884;font-size:15px;margin-left:4px;">${formatCurrency(total)}</strong>
          ${extraCharges.length > 0 ? `<span style="font-size:11px;color:#8696a0;margin-left:8px;">(Includes ${extraCharges.length} extra charge${extraCharges.length > 1 ? 's' : ''})</span>` : ''}
        </div>
        <div style="font-size:12px;color:#8696a0;">
          Order #${escapeHtml(staged.order_id || '')}
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding-top:4px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="btn-resend-bill-wa" style="height:34px;padding:0 12px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;color:#e9edef;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Resend bill to customer WhatsApp">
            <span class="material-symbols-outlined" style="font-size:16px;color:#00a884;">send</span>
            Resend Bill via WhatsApp
          </button>
          <button type="button" id="btn-copy-staged-bill" style="height:34px;padding:0 12px;background:#202c33;border:1px solid #3b4a54;border-radius:6px;color:#e9edef;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Copy complete bill to clipboard">
            <span class="material-symbols-outlined" style="font-size:16px;color:#8696a0;">content_copy</span>
            Copy Bill Text
          </button>
          <button type="button" id="btn-cancel-staged-order" style="height:34px;padding:0 12px;background:#202c33;border:1px solid #ea4335;border-radius:6px;color:#ea4335;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Cancel this staged order">
            <span class="material-symbols-outlined" style="font-size:16px;">cancel</span>
            Cancel Order
          </button>
        </div>

        <div style="display:flex;align-items:center;gap:8px;">
          <button type="button" id="btn-payment-unconfirmed" style="height:34px;padding:0 12px;background:#2a1f24;border:1px solid #7f1d1d;border-radius:6px;color:#fca5a5;font-size:12px;font-weight:600;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Notify customer that payment was not confirmed and prompt them to retry">
            <span class="material-symbols-outlined" style="font-size:16px;color:#f87171;">cancel</span>
            Payment Unconfirmed
          </button>
          <button type="button" id="btn-counter-paid-confirm" style="height:34px;padding:0 14px;background:#00a884;border:none;border-radius:6px;color:#111b21;font-size:12.5px;font-weight:700;display:flex;align-items:center;gap:6px;cursor:pointer;" title="Confirm direct bank transfer received (if customer paid without sending receipt on chat)">
            <span class="material-symbols-outlined" style="font-size:17px;">check_circle</span>
            Confirm Bank Transfer Payment
          </button>
        </div>
      </div>
    </div>
  `;

  bindDeliveryAddressEditor(panel, convo, staged);

  const btnEdit = panel.querySelector('#btn-re-edit-charges');
  if (btnEdit) {
    btnEdit.addEventListener('click', () => {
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
      btnResend.disabled = true;
      btnResend.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">sync</span> Sending...';
      try {
        const res = await aiStore.resendBill(convo.phone);
        if (res && res.delivered === false) {
          showToast(res.warning || 'WhatsApp is not connected. Reconnect WhatsApp at top right or copy bill.', 'warning', 6000);
        } else {
          showToast('Bill resent to customer on WhatsApp!', 'success');
        }
        await loadConversation(convo.phone);
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Could not send via WhatsApp. Reconnect WhatsApp or copy bill.', 'error', 6000);
      } finally {
        btnResend.disabled = false;
        btnResend.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;color:#00a884;">send</span> Resend Bill via WhatsApp';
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
      const ok = await showConfirm(
        `Mark payment as unconfirmed for Order #${staged.order_id || ''}?\nThis will notify the customer to check with their bank or retry sending their receipt.`,
        e.currentTarget || btnReject,
        { danger: true, okLabel: 'Send Notice', cancelLabel: 'Cancel' }
      );
      if (!ok) return;

      btnReject.disabled = true;
      btnReject.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">sync</span> Sending...';
      try {
        await aiStore.rejectPayment(convo.phone);
        showToast('Payment marked unconfirmed. Customer notified to retry.', 'info');
        panel.dataset.view = '';
        await loadConversation(convo.phone);
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to update payment status.', 'error');
      } finally {
        if (btnReject) {
          btnReject.disabled = false;
          btnReject.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;color:#f87171;">cancel</span> Payment Unconfirmed';
        }
      }
    });
  }

  const btnConfirmCounter = panel.querySelector('#btn-counter-paid-confirm');
  if (btnConfirmCounter) {
    btnConfirmCounter.addEventListener('click', async (e) => {
      const ok = await showConfirm(
        delivery
          ? `Confirm direct bank transfer of ${formatCurrency(total)} for delivery order #${staged.order_id || ''}?\nThis records the transfer and moves the order into the dispatch queue.`
          : `Confirm direct bank transfer of ${formatCurrency(total)} for Order #${staged.order_id || ''}?\nThis records the transfer and pushes the order to active bills and the kitchen.`,
        e.currentTarget || btnConfirmCounter,
        { okLabel: 'Confirm Transfer', cancelLabel: 'Cancel' }
      );
      if (!ok) return;

      btnConfirmCounter.disabled = true;
      btnConfirmCounter.innerHTML = '<span class="material-symbols-outlined" style="font-size:16px;">sync</span> Confirming...';
      try {
        await aiStore.confirmPayment(convo.phone, 'WhatsApp Transfer');
        showToast(delivery
          ? 'Bank transfer confirmed! Order is being prepared for dispatch.'
          : 'Bank transfer confirmed! Order sent to kitchen and active bills.', 'success');
        panel.dataset.view = '';
        await loadConversation(convo.phone);
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to confirm payment', 'error');
      } finally {
        if (btnConfirmCounter) {
          btnConfirmCounter.disabled = false;
          btnConfirmCounter.innerHTML = '<span class="material-symbols-outlined" style="font-size:17px;">check_circle</span> Confirm Bank Transfer Payment';
        }
      }
    });
  }

  const btnCancelStaged = panel.querySelector('#btn-cancel-staged-order');
  if (btnCancelStaged) {
    btnCancelStaged.addEventListener('click', () => {
      cancelStagedOrActiveOrder(convo, staged);
    });
  }
}

async function cancelStagedOrActiveOrder(convo, staged) {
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
          convo.staged_order_id = '';
          convo.order_stage = 'CANCELLED';
          convo.staged_order = null;
        }
        const panel = document.getElementById('ai-chat-staging-panel');
        if (panel) {
          panel.style.display = 'none';
          panel.innerHTML = '';
          panel.dataset.view = '';
        }
        await loadConversation(convo.phone);
        await loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to cancel order', 'error');
      }
    }
  });
}

function renderDeliveryConfirmedView(panel, convo) {
  panel.dataset.view = 'delivery_confirmed';
  const staged = convo.staged_order || {};
  const total = Number(staged.total || 0);
  const address = deliveryAddressForStaged(staged);
  const status = String(staged.status || 'PENDING').toUpperCase();
  const alreadyDelivered = status === 'FULFILLED';
  const statusLabel = alreadyDelivered
    ? 'Delivered'
    : (status === 'PROCESSING' ? 'Preparing for dispatch' : 'Paid • Awaiting dispatch');
  const riderMatch = String(staged.server_notes || '').match(/Rider:\s*([^|]+)/i);
  const riderDetail = riderMatch ? riderMatch[1].trim() : '';

  panel.innerHTML = `
    <div style="padding:14px 18px;display:flex;flex-direction:column;gap:10px;background:#182229;border-bottom:1px solid #2a3942;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span class="material-symbols-outlined" style="color:#00a884;font-size:22px;">${alreadyDelivered ? 'task_alt' : 'delivery_dining'}</span>
          <span style="color:#e9edef;font-weight:700;font-size:14px;">Delivery Paid • ${escapeHtml(statusLabel)}</span>
        </div>
        <span style="font-size:11px;padding:2px 8px;border-radius:12px;background:rgba(0,168,132,0.2);color:#00a884;font-weight:700;">PAID</span>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;background:#202c33;border-radius:8px;padding:10px 12px;">
        <div style="display:flex;flex-direction:column;gap:3px;min-width:0;flex:1;">
          <span style="font-size:11px;color:#8696a0;font-weight:600;">📍 Deliver to</span>
          <span style="font-size:12.5px;color:#e9edef;line-height:1.4;">${escapeHtml(address || 'Address not recorded')}</span>
        </div>
        <button type="button" id="btn-copy-delivery-address" style="flex-shrink:0;height:28px;padding:0 9px;background:#202c33;border:1px solid #3b4a54;border-radius:6px;color:#53bdeb;font-size:11px;font-weight:700;cursor:pointer;">Copy</button>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;background:#202c33;padding:9px 12px;border-radius:8px;">
        <div style="font-size:12.5px;color:#d1d7db;">
          <span>Paid: </span>
          <strong style="color:#00a884;font-size:15px;margin-left:4px;">${formatCurrency(total)}</strong>
        </div>
        <div style="font-size:12px;color:#8696a0;">Order #${escapeHtml(staged.order_id || '')}</div>
      </div>

      ${riderDetail ? `
        <div style="display:flex;align-items:flex-start;gap:8px;background:#202c33;border:1px solid #2a3942;border-radius:8px;padding:9px 12px;">
          <span class="material-symbols-outlined" style="font-size:17px;color:#00a884;">two_wheeler</span>
          <div style="display:flex;flex-direction:column;gap:2px;min-width:0;">
            <span style="font-size:11px;color:#8696a0;font-weight:600;">Rider sent to customer</span>
            <span style="font-size:12px;color:#e9edef;">${escapeHtml(riderDetail)}</span>
          </div>
        </div>
      ` : ''}

      ${alreadyDelivered ? `
        <div style="display:flex;align-items:center;justify-content:center;gap:6px;height:38px;border-radius:8px;background:rgba(0,168,132,0.12);color:#00a884;font-size:12.5px;font-weight:700;">
          <span class="material-symbols-outlined" style="font-size:18px;">task_alt</span> Order delivered
        </div>
      ` : `
        <button type="button" id="btn-send-rider" style="height:38px;background:#202c33;border:1px solid #00a884;border-radius:8px;color:#00a884;font-size:12.5px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
          <span class="material-symbols-outlined" style="font-size:18px;">two_wheeler</span>
          ${riderDetail ? 'Update Rider Details' : 'Send Rider Details'}
        </button>
        <div style="display:flex;gap:8px;width:100%;">
          <button type="button" id="btn-cancel-delivery" style="flex:1;height:40px;background:#202c33;border:1px solid #ea4335;border-radius:8px;color:#ea4335;font-size:12.5px;font-weight:700;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:18px;">cancel</span>
            Cancel Order
          </button>
          <button type="button" id="btn-mark-delivered" style="flex:1.5;height:40px;background:#00a884;border:none;border-radius:8px;color:#111b21;font-size:13px;font-weight:800;display:flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;">
            <span class="material-symbols-outlined" style="font-size:19px;font-weight:800;">task_alt</span>
            Mark as Delivered
          </button>
        </div>
        <div style="font-size:11px;color:#8696a0;line-height:1.35;text-align:center;">
          Closes the order and removes it from active bills.
        </div>
      `}
    </div>
  `;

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
    btnRider.addEventListener('click', () => openRiderDetailsModal(convo, staged));
  }

  const btnCancelDelivery = panel.querySelector('#btn-cancel-delivery');
  if (btnCancelDelivery) {
    btnCancelDelivery.addEventListener('click', () => {
      cancelStagedOrActiveOrder(convo, staged);
    });
  }

  const btnDelivered = panel.querySelector('#btn-mark-delivered');
  if (btnDelivered) {
    btnDelivered.addEventListener('click', async (e) => {
      const ok = await showConfirm(
        `Mark delivery order #${staged.order_id || ''} as Delivered?\n\nPayment of ${formatCurrency(total)} is already recorded. This closes the order and removes it from active bills. It cannot be undone from this chat.`,
        e.currentTarget || btnDelivered,
        { okLabel: 'Mark Delivered', cancelLabel: 'Cancel' }
      );
      if (!ok) return;

      btnDelivered.disabled = true;
      btnDelivered.innerHTML = '<span class="material-symbols-outlined" style="font-size:18px;">sync</span> Closing order...';
      try {
        await aiStore.markDelivered(convo.phone);
        showToast('Order marked as delivered.', 'success');
        panel.dataset.view = '';
        await loadConversation(convo.phone);
        loadConversations();
      } catch (err) {
        showToast(err?.message || 'Failed to mark order delivered', 'error');
      } finally {
        if (btnDelivered) {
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
  const existing = document.getElementById('ai-rider-modal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'ai-rider-modal';
  overlay.className = 'modal-overlay';
  overlay.style = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.7);padding:20px;';
  overlay.innerHTML = `
    <div style="width:340px;max-width:92vw;background:#111b21;border:1px solid #2a3942;border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:10px;box-shadow:0 16px 48px rgba(0,0,0,0.6);">
      <div style="display:flex;align-items:center;gap:8px;">
        <span class="material-symbols-outlined" style="color:#00a884;font-size:20px;">two_wheeler</span>
        <span style="color:#e9edef;font-weight:700;font-size:14px;">Send Rider Details</span>
      </div>
      <div style="font-size:11.5px;color:#8696a0;line-height:1.45;">
        Order #${escapeHtml(staged.order_id || '')} for ${escapeHtml(deliveryAddressForStaged(staged) || 'this customer')}.
        The customer is told the rider's name and number so they know who to expect.
      </div>
      <input id="ai-rider-name" type="text" placeholder="Rider name" style="height:34px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12.5px;outline:none;" />
      <input id="ai-rider-phone" type="tel" placeholder="Rider phone number" style="height:34px;background:#2a3942;border:1px solid #3b4a54;border-radius:6px;padding:0 10px;color:#e9edef;font-size:12.5px;outline:none;" />
      <div style="display:flex;gap:8px;justify-content:flex-end;">
        <button type="button" id="ai-rider-cancel" style="height:32px;padding:0 12px;background:#202c33;border:1px solid #3b4a54;border-radius:6px;color:#8696a0;font-size:12px;font-weight:600;cursor:pointer;">Cancel</button>
        <button type="button" id="ai-rider-send" style="height:32px;padding:0 14px;background:#00a884;border:none;border-radius:6px;color:#111b21;font-size:12px;font-weight:700;cursor:pointer;">Send to Customer</button>
      </div>
    </div>
  `;
  overlay.addEventListener('click', (ev) => {
    if (ev.target === overlay) overlay.remove();
  });
  document.body.appendChild(overlay);

  overlay.querySelector('#ai-rider-cancel').addEventListener('click', () => overlay.remove());

  const sendBtn = overlay.querySelector('#ai-rider-send');
  sendBtn.addEventListener('click', async () => {
    const name = (overlay.querySelector('#ai-rider-name').value || '').trim();
    const riderPhone = (overlay.querySelector('#ai-rider-phone').value || '').trim();
    if (!name) {
      showToast("Enter the rider's name.", 'warning');
      return;
    }
    if (riderPhone.replace(/\D/g, '').length < 7) {
      showToast("Enter the rider's phone number so the customer can reach them.", 'warning');
      return;
    }

    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending...';
    try {
      const res = await aiStore.sendRiderDetails(convo.phone, name, riderPhone);
      overlay.remove();
      if (res && res.delivered === false) {
        showToast(res.warning || 'Rider saved, but WhatsApp is not connected. Reconnect WhatsApp or message the customer directly.', 'warning', 6000);
      } else {
        showToast('Rider details sent to the customer.', 'success');
      }
      await loadConversation(convo.phone);
      loadConversations();
    } catch (err) {
      showToast(err?.message || 'Failed to send rider details', 'error');
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send to Customer';
    }
  });
}

function openReceiptLightbox(url) {
  let overlay = document.getElementById('ai-receipt-lightbox');
  if (overlay) overlay.remove();

  overlay = document.createElement('div');
  overlay.id = 'ai-receipt-lightbox';
  overlay.style = 'position:fixed;top:0;left:0;width:100vw;height:100vh;background:rgba(0,0,0,0.85);z-index:99999;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:20px;';
  overlay.onclick = () => overlay.remove();

  overlay.innerHTML = `
    <div style="position:relative;max-width:90vw;max-height:90vh;display:flex;flex-direction:column;align-items:center;" onclick="event.stopPropagation()">
      <button style="position:absolute;top:-40px;right:0;background:rgba(255,255,255,0.2);border:none;color:#fff;font-size:24px;border-radius:50%;width:36px;height:36px;cursor:pointer;display:flex;align-items:center;justify-content:center;" onclick="document.getElementById('ai-receipt-lightbox').remove()">✕</button>
      <img src="${url}" style="max-width:85vw;max-height:85vh;object-fit:contain;border-radius:8px;box-shadow:0 8px 32px rgba(0,0,0,0.8);" />
    </div>
  `;
  document.body.appendChild(overlay);
}

// Expose to window so inline onclick="openReceiptLightbox(...)" attributes work
window.openReceiptLightbox = openReceiptLightbox;
