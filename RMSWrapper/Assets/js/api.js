/**
 * api.js — HTTP client wrapping the Go/Fiber backend.
 * Base URL: dynamically derived from window.location.origin
 * All protected endpoints send Authorization: Bearer <token>
 */

import { clearSession, getToken } from './auth.js';
import { ws } from './ws.js';
import { safeGetStorage } from './utils/storage.js';

export function getServerUrl() {
  if (typeof window !== 'undefined') {
    if (window.__RMS_SERVER_URL__) return window.__RMS_SERVER_URL__;
    // Native APK fallback: the injected JS variable normally exists, but the
    // bridge survives page reloads and is the source of truth on Android.
    try {
      if (window.RMSNativeBridge && typeof window.RMSNativeBridge.getServerUrl === 'function') {
        const nativeUrl = window.RMSNativeBridge.getServerUrl();
        if (nativeUrl && nativeUrl.startsWith('http')) {
          window.__RMS_SERVER_URL__ = nativeUrl.replace(/\/+$/, '');
          return window.__RMS_SERVER_URL__;
        }
      }
    } catch (_) {}
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const serverParam = urlParams.get('server');
      if (serverParam && (serverParam.startsWith('http://') || serverParam.startsWith('https://'))) {
        window.__RMS_SERVER_URL__ = serverParam.replace(/\/+$/, '');
        try { localStorage.setItem('rms_server_url', window.__RMS_SERVER_URL__); } catch (_) {}
        return window.__RMS_SERVER_URL__;
      }
    } catch (_) {}
    try {
      const stored = localStorage.getItem('rms_server_url');
      if (stored && stored.startsWith('http')) return stored;
    } catch (_) {}
    if (window.location && window.location.origin) {
      const origin = window.location.origin;
      if (!origin.includes('androidplatform.net') && !origin.startsWith('file:') && origin !== 'null') {
        return origin;
      }
    }
  }
  return '';
}

// Normalize origin when served from a non-standard scheme or embedded in APK
export function apiOrigin() {
  const server = getServerUrl();
  if (server) return server.replace(/\/+$/, '');
  if (typeof window !== 'undefined' && window.location && window.location.origin) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return '';
}

export function getBaseUrl() {
  return apiOrigin();
}

export const BASE_URL = apiOrigin();

if (typeof window !== 'undefined') {
  window.__setRmsServer = function(url) {
    if (!url) return;
    url = url.trim().replace(/\/+$/, '');
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      url = 'http://' + url;
    }
    window.__RMS_SERVER_URL__ = url;
    try {
      localStorage.setItem('rms_server_url', url);
    } catch (_) {}
    console.log('[RMS] Active server URL configured to:', url);
  };
}

/** Build standard request headers */
function buildHeaders(endpoint, extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  
  // Use the canonical getToken() which checks both localStorage AND sessionStorage
  const token = getToken();

  if (token && token !== 'undefined' && token !== 'null') {
    headers['Authorization'] = `Bearer ${token}`;
  } else {
    // Suppress warning for known public endpoints
    if (endpoint && !endpoint.includes('/auth/login') && !endpoint.includes('/roster/public') && !endpoint.includes('/auth/staff-roster') && !endpoint.includes('/printers')) {
      console.warn(`[API Interceptor] Warning: Outgoing request to ${endpoint} has NO valid token!`);
    }
  }

  // Add workspace context header if available
  const userData = safeGetStorage('rms_user_data') || sessionStorage.getItem('rms_user_data');
  if (userData) {
    try {
      const user = JSON.parse(userData);
      if (user.workspace_id) {
        headers['X-Workspace-ID'] = user.workspace_id;
      }
    } catch (_) {}
  }
  
  return headers;
}

let isHandling401 = false;

function handle401Unauthorized() {
  if (isHandling401) return;
  isHandling401 = true;

  try {
    clearSession();
    ws.disconnect();
  } catch (e) {
    console.error('[API] Error during 401 cleanup:', e);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('rms:unauthorized'));
  }

  setTimeout(() => { isHandling401 = false; }, 2000);
}

/** Core fetch wrapper with error normalization & 401 interceptor */
async function fetchWithTimeout(url, opts, timeoutMs) {
  if (!(timeoutMs > 0)) return fetch(url, opts);
  const controller = new AbortController();
  const externalSignal = opts.signal;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', () => controller.abort(externalSignal.reason), { once: true });
    }
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new Error('Request timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function request(method, path, body = null, options = {}) {
  let signal = options?.signal;
  if (!signal && options instanceof AbortSignal) {
    signal = options;
  }
  // For GET (read) requests, auto-attach active navigation signal if available
  if (!signal && method === 'GET' && typeof window !== 'undefined' && typeof window.getNavigationSignal === 'function') {
    const navSignal = window.getNavigationSignal();
    if (navSignal && !navSignal.aborted) {
      signal = navSignal;
    }
  }

  const opts = {
    method,
    headers: buildHeaders(path, options?.headers),
    cache: 'no-store',
    ...(signal ? { signal } : {})
  };
  if (body) opts.body = JSON.stringify(body);

  try {
    const res = await fetchWithTimeout(`${apiOrigin()}${path}`, opts, Number(options?.timeoutMs || 0));
    if (res.status === 401) {
      handle401Unauthorized();
      const err = await res.json().catch(() => ({ message: 'Unauthorized' }));
      throw new Error(err.message || 'HTTP 401');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: res.statusText }));
      const errorObj = new Error(err.message || err.error || `HTTP ${res.status}`);
      errorObj.status = res.status;
      throw errorObj;
    }
    return res.status === 204 ? null : res.json();
  } catch (err) {
    if (err.name === 'AbortError') {
      console.debug(`[API] In-flight request to ${path} aborted`);
      throw err;
    }
    throw err;
  }
}

const normalizePath = (path) => path.startsWith('/api/v1') ? path : '/api/v1' + (path.startsWith('/') ? path : '/' + path);

export const api = {
  get: (path, options) => request('GET', normalizePath(path), null, options),
  post: (path, body, options) => request('POST', normalizePath(path), body, options),
  put: (path, body, options) => request('PUT', normalizePath(path), body, options),
  patch: (path, body, options) => request('PATCH', normalizePath(path), body, options),
  delete: (path, options) => request('DELETE', normalizePath(path), null, options)
};

/* ── Health ─────────────────────────────────────────────────────────────── */

/** GET /health — liveness probe */
export async function checkHealth() {
  return request('GET', '/health');
}

/* ── Orders ─────────────────────────────────────────────────────────────── */

export async function getOrder(orderID) {
  return request('GET', `/api/v1/orders/${orderID}`);
}

/**
 * POST /api/v1/orders
 * @param {{ source: string, table_id?: string, items: Array }} payload
 * @returns {Promise<MasterOrder>}
 */
export async function createOrder(payload) {
  return request('POST', '/api/v1/orders', payload);
}

/**
 * PUT /api/v1/orders/:orderID
 * @param {string} orderID 
 * @param {object} payload 
 * @returns {Promise<MasterOrder>}
 */
export async function appendToOrder(orderID, payload) {
  return request('PUT', `/api/v1/orders/${orderID}`, payload);
}

/**
 * PUT /api/v1/orders/:orderID/items
 * @param {string} orderID 
 * @param {object} payload 
 * @returns {Promise<MasterOrder>}
 */
export async function updateOrderItems(orderID, payload) {
  return request('PUT', `/api/v1/orders/${orderID}/items`, payload);
}

/**
 * POST /api/v1/orders/:orderID/fulfill
 * Marks an already-paid active order (e.g. prepaid WhatsApp dine-in / pickup) as FULFILLED without double-charging.
 */
export async function fulfillOrder(orderID) {
  return request('POST', `/api/v1/orders/${orderID}/fulfill`);
}

/**
 * GET /api/v1/orders
 * @returns {Promise<{ orders: MasterOrder[], note?: string }>}
 */
export async function listOrders() {
  return request('GET', '/api/v1/orders');
}

/**
 * PATCH /api/v1/orders/:orderID/subtickets/:subTicketID/status
 * @param {string} orderID
 * @param {string} subTicketID
 * @param {string} status — 'PENDING'|'PREPARING'|'READY'|'FULFILLED'
 */
export async function updateSubTicketStatus(orderID, subTicketID, status, inventoryAction) {
  return request(
    'PATCH',
    `/api/v1/orders/${orderID}/subtickets/${subTicketID}/status`,
    { status, inventory_action: inventoryAction }
  );
}

/**
 * POST /api/v1/orders/:orderID/print
 */
export async function retrySubTicketPrint(orderID, subTicketID) {
  return request(
    'POST',
    `/api/v1/orders/${orderID}/print`,
    { sub_ticket_id: subTicketID }
  );
}

/**
 * PATCH /api/v1/orders/:orderID/notes
 * @param {string} orderID
 * @param {string} notes
 */
export async function updateOrderNotes(orderID, notes) {
  return request('PATCH', `/api/v1/orders/${orderID}/notes`, { server_notes: notes });
}

/* ── Inventory ──────────────────────────────────────────────────────────── */

export async function getInventory() {
  return request('GET', '/api/v1/inventory');
}

export async function upsertInventory(item) {
  const itemId = item.item_id || item.id;
  return request('PUT', `/api/v1/inventory/${encodeURIComponent(itemId)}`, item);
}

export async function deleteInventory(itemId) {
  return request('DELETE', `/api/v1/inventory/${itemId}`);
}

/* ── Settings ───────────────────────────────────────────────────────────── */

export async function getSettings() {
  return request('GET', '/api/v1/settings');
}

export async function updateSettings(settings) {
  return request('PUT', '/api/v1/settings', settings);
}

/* ── CFD media (customer-facing display carousel) ───────────────────────── */

// The media library deliberately does NOT go through request(): that helper
// JSON-stringifies the body and hardcodes a JSON content type, neither of which
// works for a multipart upload. FormData must be passed through untouched so
// the browser sets the multipart boundary itself.

/**
 * Upload pictures/videos picked from the operator's machine.
 *
 * @param {File[]} files
 * @param {string} [workspace]
 * @returns {Promise<{files: Array, rejected: Array}>}
 */
export async function uploadCFDMedia(files, workspace) {
  const fd = new FormData();
  for (const f of files) fd.append('files', f, f.name);

  const headers = { ...buildHeaders('/api/v1/cfd/media') };
  delete headers['Content-Type']; // the browser sets the multipart boundary
  if (workspace) headers['X-Workspace-ID'] = workspace;

  const query = workspace ? `?workspace=${encodeURIComponent(workspace)}` : '';
  const res = await fetch(`${apiOrigin()}/api/v1/cfd/media${query}`, {
    method: 'POST',
    headers,
    body: fd,
    cache: 'no-store',
    credentials: 'same-origin',
  });

  const payload = await res.json().catch(() => ({ files: [], rejected: [] }));
  if (!res.ok) {
    const errorObj = new Error(payload.error || `HTTP ${res.status}`);
    errorObj.status = res.status;
    errorObj.rejected = payload.rejected || [];
    throw errorObj;
  }
  return payload;
}

/** List media already uploaded for a workspace. */
export async function listCFDMedia(workspace) {
  const query = workspace ? `?workspace=${encodeURIComponent(workspace)}` : '';
  return request('GET', `/api/v1/cfd/media${query}`);
}

/** Delete one uploaded file by its stored name. */
export async function deleteCFDMedia(name, workspace) {
  const query = workspace ? `?workspace=${encodeURIComponent(workspace)}` : '';
  return request('DELETE', `/api/v1/cfd/media/${encodeURIComponent(name)}${query}`);
}

/* ── Staff ──────────────────────────────────────────────────────────────── */

export async function listStaff() {
  return request('GET', '/api/v1/staff');
}

export async function createStaff(staff) {
  return request('POST', '/api/v1/staff', staff);
}

export async function updateStaff(userId, staff) {
  return request('PUT', `/api/v1/staff/${userId}`, staff);
}

export async function deleteStaff(userId) {
  return request('DELETE', `/api/v1/staff/${userId}`);
}

/**
 * GET /api/v1/auth/staff-roster — Unauthenticated public endpoint for roster sync on login screen
 */
export async function getPublicStaffRoster() {
  return request('GET', '/api/v1/auth/staff-roster');
}

/* ── Attendance ─────────────────────────────────────────────────────────── */

/**
 * POST /api/v1/time/clock-in — persist a clock-in (and its lateness) server-side.
 *
 * Without this the lateness only exists in the browser profile where the staff
 * member clocked in, so a superadmin on another device sees nothing until the
 * record is manually copied. The backend re-normalises lateness (whole minutes,
 * grace period applied) so the figure that becomes a pay deduction cannot be
 * inflated by the client.
 */
export async function recordClockIn(payload) {
  return request('POST', '/api/v1/time/clock-in', payload);
}

/**
 * GET /api/v1/time/lateness?month=YYYY-MM — recorded late clock-ins for a month,
 * scoped server-side to the caller's workspace (Restaurant or Bar & Grill).
 */
export async function fetchLateness(month) {
  const q = month ? `?month=${encodeURIComponent(month)}` : '';
  return request('GET', `/api/v1/time/lateness${q}`);
}

/* ── Transactions ───────────────────────────────────────────────────────── */

/**
 * GET /api/v1/transactions
 */
export async function listTransactions() {
  return request('GET', '/api/v1/transactions');
}

/**
 * POST /api/v1/transactions
 */
export async function createTransaction(payload, options = {}) {
  return request('POST', '/api/v1/transactions', payload, options);
}

export async function refundTransaction(transactionId, payload, options = {}) {
  return request('POST', `/api/v1/transactions/${transactionId}/refund`, payload, options);
}

export async function sendKitchenPrint(payload) {
  return request('POST', '/api/v1/kitchen/print', payload);
}

export async function sendGrillPrint(payload) {
  return request('POST', '/api/v1/grill/print', payload);
}

export async function fetchActiveTables() {
  return request('GET', '/api/v1/tables/active');
}

export async function commitInventory(orderID) {
  return request('POST', `/api/v1/orders/${orderID}/commit-inventory`);
}


export async function deleteLatenessShift(shiftId) {
  return request('DELETE', `/api/v1/time/lateness/${encodeURIComponent(shiftId)}`);
}

export async function deleteLatenessPeriod(month, { staffId = '', closedOnly = false } = {}) {
  const params = new URLSearchParams();
  if (month) params.set('month', month);
  if (staffId) params.set('staff_id', staffId);
  if (closedOnly) params.set('closed_only', '1');
  const q = params.toString() ? `?${params.toString()}` : '';
  return request('DELETE', `/api/v1/time/lateness${q}`);
}

export async function resumeShiftOverride(staffId) {
  return request('POST', '/api/v1/time/override-reentry', { staff_id: staffId });
}

export async function uploadMenuFlyers(files, workspace = 'RESTAURANT') {
  const fd = new FormData();
  for (const f of files) fd.append('files', f, f.name);
  fd.append('workspace', workspace);

  const headers = { ...buildHeaders('/api/v1/ai/menu-flyers') };
  delete headers['Content-Type'];
  if (workspace) headers['X-Workspace-ID'] = workspace;

  const query = `?workspace=${encodeURIComponent(workspace || 'RESTAURANT')}`;
  const res = await fetch(`${apiOrigin()}/api/v1/ai/menu-flyers${query}`, {
    method: 'POST',
    headers,
    body: fd,
    cache: 'no-store',
    credentials: 'same-origin',
  });
  const payload = await res.json().catch(() => ({ files: [], error: 'Upload failed' }));
  if (!res.ok) {
    throw new Error(payload.error || `HTTP ${res.status}`);
  }
  return payload;
}

export async function listMenuFlyers(workspace = '') {
  const query = workspace ? `?workspace=${encodeURIComponent(workspace)}` : '';
  return request('GET', `/api/v1/ai/menu-flyers${query}`);
}

export async function deleteMenuFlyer(name, workspace = 'RESTAURANT') {
  const query = `?workspace=${encodeURIComponent(workspace || 'RESTAURANT')}`;
  return request('DELETE', `/api/v1/ai/menu-flyers/${encodeURIComponent(name)}${query}`);
}

export async function refreshSessionToken() {
  return request('POST', '/api/v1/auth/refresh', {});
}

export async function getAIMenuAvailability(workspace = '') {
  const query = workspace && workspace !== 'ALL' ? `?workspace=${encodeURIComponent(workspace)}` : '';
  return request('GET', `/api/v1/ai/menu-availability${query}`);
}

export async function setAIMenuItemAvailability(itemId, available) {
  return request('PUT', `/api/v1/ai/menu-availability/${encodeURIComponent(itemId)}`, { available: !!available });
}

export async function bulkSetAIMenuAvailability({ item_ids = [], workspace = '', available = true } = {}) {
  return request('PUT', '/api/v1/ai/menu-availability/bulk', {
    item_ids,
    workspace,
    available: !!available,
  });
}

