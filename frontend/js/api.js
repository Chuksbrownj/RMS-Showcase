/**
 * api.js — HTTP client wrapping the Go/Fiber backend.
 * Base URL: http://localhost:8080
 * All protected endpoints send Authorization: Bearer <token>
 */

// Derive API base URL from current origin (works in dev and production)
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

export async function listInventory() {
  return request('GET', '/api/v1/inventory');
}

export async function saveInventoryItem(item) {
  return request('PUT', `/api/v1/inventory/${encodeURIComponent(item.item_id)}`, item);
}

export async function deleteInventoryItem(itemID) {
  return request('DELETE', `/api/v1/inventory/${encodeURIComponent(itemID)}`);
}

/* ── Staff ─────────────────────────────────────────────────────────────── */

/**
 * GET /api/v1/staff
 * @returns {Promise<{ staff: StaffEmployee[] }>}
 */
export async function listStaff() {
  return request('GET', '/api/v1/staff');
}

/**
 * POST /api/v1/staff
 * @param {Object} payload - Staff creation data
 * @returns {Promise<{ id: string, name: string, role: string }>}
 */
export async function createStaff(payload) {
  return request('POST', '/api/v1/staff', payload);
}

/**
 * PUT /api/v1/staff/:userID
 * @param {string} userID
 * @param {Object} payload - Staff update data
 */
export async function updateStaff(userID, payload) {
  return request('PUT', `/api/v1/staff/${encodeURIComponent(userID)}`, payload);
}

/**
 * DELETE /api/v1/staff/:userID
 * @param {string} userID
 */
export async function deleteStaff(userID) {
  return request('DELETE', `/api/v1/staff/${encodeURIComponent(userID)}`);
}
