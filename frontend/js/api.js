/**
 * api.js — HTTP client wrapping the Go/Fiber backend.
 * Base URL: dynamically derived from window.location
 * All protected endpoints send Authorization: Bearer <token>
 */

const BASE_URL = window.location.origin;

/** Retrieve the stored JWT token */
function getToken() {
  return sessionStorage.getItem('rms_token');
}

/** Build standard request headers */
function buildHeaders(extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  return headers;
}

/** Core fetch wrapper with error normalization */
async function request(method, path, body = null) {
  const opts = { method, headers: buildHeaders() };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(`${BASE_URL}${path}`, opts);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: res.statusText }));
    throw new Error(err.message || `HTTP ${res.status}`);
  }
  return res.status === 204 ? null : res.json();
}

/* ── Health ─────────────────────────────────────────────────────────────── */

/** GET /health — liveness probe */
export async function checkHealth() {
  return request('GET', '/health');
}

/* ── Orders ─────────────────────────────────────────────────────────────── */

/**
 * POST /api/v1/orders
 * @param {{ source: string, table_id?: string, items: Array }} payload
 * @returns {Promise<MasterOrder>}
 */
export async function createOrder(payload) {
  return request('POST', '/api/v1/orders', payload);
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
export async function updateSubTicketStatus(orderID, subTicketID, status) {
  return request(
    'PATCH',
    `/api/v1/orders/${orderID}/subtickets/${subTicketID}/status`,
    { status }
  );
}

/* ── Inventory ──────────────────────────────────────────────────────────── */

export async function getInventory() {
  return request('GET', '/api/v1/inventory');
}

export async function upsertInventory(item) {
  return request('PUT', `/api/v1/inventory/${item.id || item.item_id}`, item);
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
