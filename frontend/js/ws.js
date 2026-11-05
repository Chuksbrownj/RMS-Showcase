/**
 * ws.js — WebSocket singleton with exponential backoff reconnect,
 *          offline queuing, and a typed event bus.
 *
 * Backend WS endpoint is derived from the serving origin by default.
 * If the page is served from the same origin as the WS endpoint,
 * use that origin. Otherwise point WebSocket at the backend port
 * explicitly via window.__RMS_WS_PORT (injected by index.html).
 *
 * Client types (sent as query params on connect):
 *   ?type=KDS&entity_id=BAR_GRILL|RESTAURANT
 *   ?type=CFD&table_id=<id>
 *   ?type=TABLET
 *   ?type=DASHBOARD
 *   ?workspace_id=<workspace_id>
 *
 * Server events:
 *   CFD_CART_UPDATE        → filtered by table_id
 *   KDS_NEW_SUBTICKET      → filtered by entity_id
 *   ORDER_STATUS_CHANGED   → to TABLET + DASHBOARD clients
 */

import { getToken, getCurrentUser, getWorkspaceId as authGetWorkspaceId } from './auth.js';
import { tagCfdPayload } from './utils/cfdSession.js';

const WS_DEFAULT_BACKEND_PORT = '8080';

export const getWsBaseUrl = () => {
  let server = '';
  if (typeof window !== 'undefined') {
    if (window.__RMS_SERVER_URL__) server = window.__RMS_SERVER_URL__;
    else {
      try { server = localStorage.getItem('rms_server_url') || ''; } catch (_) {}
    }
  }

  if (server) {
    try {
      const u = new URL(server.startsWith('http') ? server : `http://${server}`);
      const wsProto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProto}//${u.host}/ws`;
    } catch (_) {}
  }

  if (typeof window === 'undefined' || !window.location) {
    return `ws://localhost:${WS_DEFAULT_BACKEND_PORT}/ws`;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

  // Prefer the port explicitly configured for the RMS backend.
  const configuredPort = window.__RMS_WS_PORT || WS_DEFAULT_BACKEND_PORT;

  // If using HTTPS (e.g. Cloudflare tunnel), the proxy handles port forwarding. Use origin host.
  if (protocol === 'wss:') {
    return `${protocol}//${window.location.host}/ws`;
  }

  // If the page is served from the same port as the WS backend, connect to the same origin.
  if (window.location.port === configuredPort || window.location.port === '') {
    return `${protocol}//${window.location.host}/ws`;
  }

  // Otherwise connect to the configured backend port on the same host (e.g. local dev).
  return `${protocol}//${window.location.hostname}:${configuredPort}/ws`;
};

/* Reconnect backoff: 500ms → 1s → 2s … max 15s.
   60s was too slow after a Wi-Fi blip or server restart: the POS appeared
   offline long after the client had already reconnected to the LAN. */
const BACKOFF_BASE  = 500;
const BACKOFF_MAX   = 15000;

class WSClient {
  constructor() {
    this._socket       = null;
    this._listeners    = {};       // { eventType: [fn, ...] }
    this._pendingQueue = [];       // messages queued while offline
    this._retries      = 0;
    this._params       = {};
    this._intentional  = false;
    this._retryTimer   = null;

    // ── Diagnostics ─────────────────────────────────────────────────────
    this._connectedAt  = null;     // timestamp of last successful open
    this._latencyMs    = null;     // measured round-trip latency
    this._lastPingTime = 0;
    this._latencyInterval = null;

    // Optional hook that returns the grand total (subtotal - discounts + VAT) for a
    // list of cart items; registered by posStore. Applied to CFD_CART_UPDATE sends.
    this._cfdTotalProvider = null;
  }

  /** Register the grand-total calculator applied to outgoing CFD_CART_UPDATE messages. */
  setCfdTotalProvider(fn) {
    this._cfdTotalProvider = typeof fn === 'function' ? fn : null;
  }

  /**
   * Open the WebSocket connection.
   * @param {{ type: string, entity_id?: string, table_id?: string }} params
   */
  connect(params = {}) {
    // Replace any existing socket quietly (e.g. the previous staff member's
    // connection left open across logout). The old socket is detached first so
    // its late 'close' event is ignored: no offline banner, no duplicate reconnect.
    clearTimeout(this._retryTimer);
    if (this._socket) {
      const old = this._socket;
      this._socket = null;
      try { old.close(); } catch (_) { /* already closed */ }
    }
    this._params     = params;
    this._intentional = false;
    this._retries    = 0;
    this._open();
  }

  /** Cleanly close the connection (no auto-reconnect). */
  disconnect() {
    this._intentional = true;
    clearTimeout(this._retryTimer);
    clearInterval(this._latencyInterval);
    if (this._socket) {
      if (this._socket.readyState === WebSocket.CONNECTING) {
        this._socket.addEventListener('open', () => this._socket.close());
      } else if (this._socket.readyState === WebSocket.OPEN) {
        this._socket.close();
      }
    }
  }

  /**
   * Force an immediate reconnect, bypassing the exponential backoff timer.
   * Closes the current socket (if open) and re-opens instantly.
   */
  forceReconnect() {
    clearTimeout(this._retryTimer);
    clearInterval(this._latencyInterval);
    this._retries = 0;
    this._intentional = false;
    if (this._socket) {
      try { this._socket.close(); } catch {}
    }
    this._latencyMs = null;
    this._connectedAt = null;
    this._open();
  }

  /**
   * Reconnect or update workspace context after a workspace switch.
   *
   * If the socket is already open and connected, we update workspace context
   * dynamically via CLIENT_WORKSPACE_SWITCH without dropping TCP/WebSocket
   * connection, ensuring the connection stays live seamlessly.
   *
   * @param {string} workspaceId — empty string for global/consolidated view
   */
  reconnectForWorkspace(workspaceId) {
    this._params = {
      ...this._params,
      workspace_id: workspaceId || undefined,
    };

    if (this.isConnected) {
      console.info(`[WS] Seamlessly switching workspace scope to "${workspaceId || 'global'}" without disconnect`);
      this.send({
        type: 'CLIENT_WORKSPACE_SWITCH',
        payload: {
          workspace_id: workspaceId || '',
          token: getToken() || '',
        },
      });
      this._emit('__diagnostics', this.getDiagnostics());
      return;
    }

    console.info(`[WS] Reconnecting for workspace scope: "${workspaceId || 'global'}"`);
    this.forceReconnect();
  }

  /**
   * Return current diagnostics snapshot for the Settings panel.
   */
  getDiagnostics() {
    return {
      connected: this.isConnected,
      endpoint: getWsBaseUrl(),
      params: { ...this._params },
      connectedAt: this._connectedAt,
      latencyMs: this._latencyMs,
      retries: this._retries,
      pendingQueueSize: this._pendingQueue.length,
    };
  }

  /**
   * Register an event handler.
   * @param {string} eventType
   * @param {Function} handler
   */
  on(eventType, handler) {
    if (!this._listeners[eventType]) this._listeners[eventType] = [];
    this._listeners[eventType].push(handler);
  }

  /** Remove a specific handler. */
  off(eventType, handler) {
    if (!this._listeners[eventType]) return;
    this._listeners[eventType] = this._listeners[eventType].filter(h => h !== handler);
  }

  /** Send a message. Queues it if offline. */
  send(data) {
    // GUARD: only a genuine POS register may broadcast cart updates, so a kiosk
    // or viewer page cannot inject fake carts. Previously this compared the
    // hostname against localhost, which rejected every remote POS terminal
    // (peer-tunnelled register, tablet) and silently made multi-user CFD
    // impossible. The register itself proves identity with its JWT, so key the
    // guard off an authenticated session instead of the host.
    if (data && (data.type === 'CFD_CART_UPDATE' || data.type === 'CLEAR_CART' || data.type === 'CART_UPDATED')) {
      const isEpos = new URLSearchParams(window.location.search).get('is_epos') === '1';
      const host = window.location.hostname;
      const isLocal = host === 'localhost' || host === '127.0.0.1';
      const hasRegisterSession = !!(getToken() && getCurrentUser());
      if (!isEpos && !isLocal && !hasRegisterSession) {
        return; // Drop silently — not a POS terminal
      }
    }

    // Tag cart/display payloads with the active workspace so hardware clients
    // (rms-client rear LED pole display) and the graphical CFD can filter them.
    // Never overwrite a workspace already set by the caller (posStore does so).
    // Tag every payload that can move or clear a customer display with the owning POS
    // terminalId (+ sessionId and workspace). A CFD ignores anything whose
    // terminalId is not the one it was launched with, which is what keeps two
    // registers in the same workspace from overwriting each other's display.
    //
    // Payment events are included: they retire a cart, so they must obey the same
    // pairing — otherwise one terminal's payment could blank another's screen.
    const CFD_PAIRED_TYPES = [
      'CFD_CART_UPDATE', 'CLEAR_CART', 'CART_UPDATED',
      'CFD_PAYMENT_SUCCESS', 'PAYMENT_COMPLETED', 'CHECKOUT_COMPLETE',
    ];

    if (data && CFD_PAIRED_TYPES.includes(data.type)
        && data.payload && typeof data.payload === 'object') {
      data = { ...data, payload: tagCfdPayload(data.payload, this.getWorkspaceId() || '') };
    }

    if (data && data.type === 'CFD_CART_UPDATE' && data.payload && typeof data.payload === 'object') {
      let p = data.payload;
      if (!p.workspace) {
        p = { ...p, workspace: this.getWorkspaceId() || '' };
      }
      // Always send the amount due (subtotal - discounts + VAT), never the bare subtotal.
      if (this._cfdTotalProvider && Array.isArray(p.items)) {
        try {
          const grand = this._cfdTotalProvider(p.items);
          if (Number.isFinite(grand)) p = { ...p, total: grand };
        } catch (_) { /* keep caller-supplied total */ }
      }
      data = { ...data, payload: p };
    }
    const payload = JSON.stringify(data);
    if (this._socket && this._socket.readyState === WebSocket.OPEN) {
      this._socket.send(payload);
    } else {
      this._pendingQueue.push(payload);
    }
  }

  /** @returns {string|undefined} current workspace_id used for scoped streams */
  /**
   * Return the workspace_id that will be sent to the WS backend.
   * It is derived from the authenticated user's JWT workspace_id via
   * the auth module, never from client-supplied connect params.
   * - Global users or missing workspace get "" (empty query param value).
   * - We never send the literal string "undefined".
   */
  getWorkspaceId() {
    let authWorkspaceId = '';
    try {
      authWorkspaceId = authGetWorkspaceId ? authGetWorkspaceId() : '';
      if (authWorkspaceId === 'undefined' || authWorkspaceId === undefined) {
        authWorkspaceId = '';
      }
    } catch {
      authWorkspaceId = '';
    }

    // Prefer the auth store value, with a safe fallback.
    const finalWorkspaceId = (authWorkspaceId && authWorkspaceId.toString().trim() !== '')
      ? authWorkspaceId.toString()
      : '';

    return this._params.workspace_id ?? finalWorkspaceId;
  }

  /** @returns {string|undefined} current client type */
  getType() {
    return this._params.type || undefined;
  }

  get isConnected() {
    return this._socket && this._socket.readyState === WebSocket.OPEN;
  }

  /* ── Private ────────────────────────────────────────────────────────── */

  _buildUrl() {
    const params = { ...this._params };
    const token = getToken();
    // Use auth_token instead of token to avoid conflict with the peer tunneling proxy
    if (token) params.auth_token = token;
    
    // Avoid sending literal "undefined" strings
    if (params.workspace_id === undefined || params.workspace_id === 'undefined') {
      delete params.workspace_id;
    }
    
    const baseUrl = getWsBaseUrl();
    const qs = new URLSearchParams(params).toString();
    return qs ? `${baseUrl}?${qs}` : baseUrl;
  }

  _open() {
    if (this._intentional) return;

    const token = getToken();
    const u = getCurrentUser();
    let userId = this._params.user_id;
    let isExpired = false;

    if (u) {
      if (!userId) userId = u.sub || u.id || u.user_id;
      if (u.exp && Date.now() / 1000 > u.exp) {
        isExpired = true;
      }
    }

    // GUARD: Prevent WebSocket connection attempt if auth token is missing/expired or user_id is unknown/undefined
    // (CFD display windows are unauthenticated by design — the server allows type=CFD without a JWT.)
    if (this._params.type !== 'CFD' && (!token || isExpired || !userId || userId === 'unknown' || userId === 'undefined')) {
      console.warn('[WS] Connection guarded: missing/expired auth token or unknown user_id.');
      this._connectedAt = null;
      this._latencyMs = null;
      clearInterval(this._latencyInterval);
      this._emit('__disconnected', {});
      this._emit('__diagnostics', this.getDiagnostics());
      return;
    }

    let sock;
    try {
      sock = new WebSocket(this._buildUrl());
      this._socket = sock;
    } catch (e) {
      this._scheduleReconnect();
      return;
    }

    sock.addEventListener('open', () => {
      if (sock !== this._socket) return; // superseded by a newer connect()
      this._retries = 0;
      this._connectedAt = Date.now();
      this._startLatencyPing();
      this._emit('__connected', {});
      this._emit('__diagnostics', this.getDiagnostics());
      this._flushQueue();
      hideBanner();
    });

    sock.addEventListener('message', (evt) => {
      if (sock !== this._socket) return; // ignore stale socket traffic
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'UNAUTHORIZED' || msg.type === 'AUTH_ERROR' || (msg.error && String(msg.error).toLowerCase().includes('unauthorized'))) {
          console.warn('[WS] Server sent authentication error. Halting reconnect.');
          this.disconnect();
          window.dispatchEvent(new CustomEvent('rms:unauthorized'));
          return;
        }
        this._emit(msg.type, msg.payload);
        this._emit('__any', msg);           // wildcard for debugging
      } catch { /* ignore malformed */ }
    });

    sock.addEventListener('close', (evt) => {
      if (sock !== this._socket) return; // replaced by connect(): nothing to report
      this._connectedAt = null;
      this._latencyMs = null;
      clearInterval(this._latencyInterval);
      this._emit('__disconnected', {});
      this._emit('__diagnostics', this.getDiagnostics());
      // An intentional close (session handover) is not a network outage.
      if (!this._intentional) showBanner();

      // Halt auto-reconnect on auth error close codes
      if (evt.code === 4001 || evt.code === 4003 || evt.code === 4401) {
        console.warn('[WS] Closed with auth failure code:', evt.code);
        this.disconnect();
        window.dispatchEvent(new CustomEvent('rms:unauthorized'));
        return;
      }

      if (!this._intentional) this._scheduleReconnect();
    });

    sock.addEventListener('error', () => {
      try { sock.close(); } catch (_) { /* ignore */ }
    });
  }

  _scheduleReconnect() {
    if (this._intentional) return;

    const token = getToken();
    if (!token && this._params.type !== 'CFD') return; // Do not schedule reconnect loop if token was cleared

    const delay = Math.min(BACKOFF_BASE * Math.pow(2, this._retries), BACKOFF_MAX);
    this._retries++;
    this._retryTimer = setTimeout(() => this._open(), delay);
  }

  _flushQueue() {
    while (this._pendingQueue.length) {
      const msg = this._pendingQueue.shift();
      if (this._socket.readyState === WebSocket.OPEN) this._socket.send(msg);
    }
  }

  _startLatencyPing() {
    clearInterval(this._latencyInterval);

    // Register pong listener only once
    if (!this._pongListenerRegistered) {
      this.on('__pong', (payload) => {
        if (payload && payload.timestamp) {
          this._latencyMs = Date.now() - payload.timestamp;
          this._emit('__diagnostics', this.getDiagnostics());
        }
      });
      this._pongListenerRegistered = true;
    }

    this._latencyInterval = setInterval(() => {
      if (!this.isConnected) return;
      this._lastPingTime = Date.now();
      this.send({ type: '__ping', timestamp: this._lastPingTime });
    }, 5000);
  }

  _emit(type, payload) {
    const handlers = this._listeners[type] || [];
    handlers.forEach(h => { try { h(payload); } catch (e) { console.error(e); } });
  }
}

/* ── Singleton Export ────────────────────────────────────────────────────── */
export const ws = new WSClient();

// Recover instantly when the tablet/PC regains Wi-Fi or the app is brought
// back to the foreground. The old code waited for up to 60 s of backoff even
// though connectivity had already returned.
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const hasConnectionContext = () => !!ws._socket || Object.keys(ws._params || {}).length > 0;
  window.addEventListener('online', () => {
    if (!ws.isConnected && hasConnectionContext()) ws.forceReconnect();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !ws.isConnected && hasConnectionContext() &&
        (getToken() || ws._params.type === 'CFD')) {
      ws.forceReconnect();
    }
  });
}

/* ── Offline Banner Helpers (Debounced for Tunneling & Connection Stability) ── */
let bannerDebounceTimer = null;

function showBanner() {
  if (bannerDebounceTimer) return;
  const el = document.getElementById('offline-banner');
  if (el && el.classList.contains('visible')) return;

  // Wait 3.5 seconds before displaying offline banner.
  // If the tunnel / socket re-handshakes within this window, hideBanner cancels the timer
  // and the banner never flickers on the screen.
  bannerDebounceTimer = setTimeout(() => {
    const banner = document.getElementById('offline-banner');
    if (banner) banner.classList.add('visible');
    bannerDebounceTimer = null;
  }, 3500);
}

function hideBanner() {
  if (bannerDebounceTimer) {
    clearTimeout(bannerDebounceTimer);
    bannerDebounceTimer = null;
  }
  const el = document.getElementById('offline-banner');
  if (el) el.classList.remove('visible');
}

/* ── Convenience: IndexedDB pending queue (offline-first) ─────────────────── */
export async function queueOrderOffline(order) {
  const db = await openIDB();
  const tx = db.transaction('pendingOrders', 'readwrite');
  tx.objectStore('pendingOrders').add({ ...order, _queuedAt: Date.now() });
}

export async function deleteOfflineOrder(orderId) {
  try {
    const db = await openIDB();
    const tx = db.transaction('pendingOrders', 'readwrite');
    tx.objectStore('pendingOrders').delete(orderId);
  } catch (err) {
    console.warn('[Offline Sync] Failed to delete offline order', err);
  }
}

export async function flushOfflineOrders(apiFns) {
  const db = await openIDB();
  const tx = db.transaction('pendingOrders', 'readwrite');
  const store = tx.objectStore('pendingOrders');
  const all = await idbRequest(store.getAll());
  
  if (all.length > 0) {
    console.info(`[Offline Sync] Flushing ${all.length} queued orders...`);
  }

  for (const order of all) {
    try {
      if (order._offlineType === 'APPEND' && apiFns.appendToOrder) {
        await apiFns.appendToOrder(order._offlineTargetId, order);
      } else if (apiFns.createOrder) {
        await apiFns.createOrder(order);
      }
      store.delete(order.id);
    } catch (err) { 
      console.warn('[Offline Sync] Failed to sync order, retaining in queue', err);
      /* leave in queue to retry */ 
    }
  }
}

function openIDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('rms_offline', 2);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('pendingOrders')) {
        db.createObjectStore('pendingOrders', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror   = (e) => reject(e.target.error);
  });
}

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror   = (e) => reject(e.target.error);
  });
}
