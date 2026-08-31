/**
 * api.js — HTTP client wrapping the Go/Fiber backend.
 * Base URL: dynamically derived from window.location
 * All protected endpoints send Authorization: Bearer <token>
 */

import { clearSession } from './auth.js';
import { ws } from './ws.js';

const BACKEND_PORT = '8080';
const getBackendHost = () => {
  const hostname = window.location.hostname || 'localhost';
  const port = window.location.port;
  if (!port || port === '8081') {
    return `${hostname}:${BACKEND_PORT}`;
  }
  return window.location.host;
};

export const BASE_URL = `${window.location.protocol}//${getBackendHost()}`;

/** Retrieve the stored JWT token */
function getToken() {
  let token = null;
  if (typeof localStorage !== 'undefined') {
    token = localStorage.getItem('rms_token') || localStorage.getItem('auth_token');
  }
  if (!token && typeof sessionStorage !== 'undefined') {
    token = sessionStorage.getItem('rms_token') || sessionStorage.getItem('auth_token');
  }
  return token;
}

/** Build standard request headers */
function buildHeaders(extra = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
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
async function request(method, path, body = null) {
  const opts = { method, headers: buildHeaders() };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(`${BASE_URL}${path}`, opts);
  if (res.status === 401) {
    handle401Unauthorized();
    const err = await res.json().catch(() => ({ message: 'Unauthorized' }));
    throw new Error(err.message || 'HTTP 401');
  }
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
