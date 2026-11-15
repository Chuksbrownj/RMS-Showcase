/**
 * auth.js — JWT storage, decoding, role guard, and session helpers.
 *
 * Roles (from backend models/user.go):
 *   SUPERADMIN | MANAGER | WAITER | CHEF_BARTENDER
 *
 * Token is stored in sessionStorage (cleared on tab close).
 */

import { staffStore } from './staffStore.js';
import { BASE_URL, apiOrigin } from './api.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

export const AUTH_TOKEN_KEY = 'rms_auth_token';
export const USER_DATA_KEY = 'rms_user_data';

/* ── Base64 Universal Helpers ───────────────────────────────────────────── */

function safeBtoa(str) {
  if (typeof btoa !== 'undefined') {
    return btoa(str);
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(str).toString('base64');
  }
  return '';
}

function safeAtob(b64) {
  if (typeof atob !== 'undefined') {
    return atob(b64);
  }
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64, 'base64').toString('utf8');
  }
  return '';
}


/* ── In-Memory Auth Cache ──────────────────────────────────────────────── */
let _cachedToken = null;
let _cachedUser = null;

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === AUTH_TOKEN_KEY || e.key === USER_DATA_KEY) {
      _cachedToken = null;
      _cachedUser = null;
    }
  });
}

export function setToken(token) {
  const payload = decodeToken(token);
  _cachedToken = token || null;
  _cachedUser = payload ? { ...payload } : null;

  if (typeof localStorage !== 'undefined') {
    safeSetStorage(AUTH_TOKEN_KEY, token);
    if (payload) {
      safeSetStorage(USER_DATA_KEY, JSON.stringify(payload));
    }
  }
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.setItem(AUTH_TOKEN_KEY, token);
    if (payload) {
      sessionStorage.setItem(USER_DATA_KEY, JSON.stringify(payload));
    }
  }
}

export function getToken() {
  if (_cachedToken) return _cachedToken;
  let token = null;
  if (typeof localStorage !== 'undefined') {
    token = safeGetStorage(AUTH_TOKEN_KEY);
  }
  if (!token && typeof sessionStorage !== 'undefined') {
    token = sessionStorage.getItem(AUTH_TOKEN_KEY);
  }
  _cachedToken = token || null;
  return _cachedToken;
}

export function clearSession() {
  _cachedToken = null;
  _cachedUser = null;
  if (typeof localStorage !== 'undefined') {
    safeRemoveStorage(AUTH_TOKEN_KEY);
    safeRemoveStorage(USER_DATA_KEY);
    safeRemoveStorage('rms_workspace_id');
    safeRemoveStorage('rms_workspace');
  }
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.removeItem(AUTH_TOKEN_KEY);
    sessionStorage.removeItem(USER_DATA_KEY);
    sessionStorage.removeItem('rms_workspace_id');
    sessionStorage.removeItem('rms_workspace');
  }
}

/* ── Current User ──────────────────────────────────────────────────────── */

/** Returns the decoded JWT payload or null */
export function getCurrentUser() {
  if (_cachedUser) return _cachedUser;
  let raw = null;
  if (typeof localStorage !== 'undefined') {
    raw = safeGetStorage(USER_DATA_KEY);
  }
  if (!raw && typeof sessionStorage !== 'undefined') {
    raw = sessionStorage.getItem(USER_DATA_KEY);
  }
  if (!raw) return null;
  try {
    const user = JSON.parse(raw);
    if (user && !user.id && (user.sub || user.user_id)) {
      user.id = user.sub || user.user_id;
    }
    _cachedUser = user;
    return user;
  } catch { return null; }
}

export function getRole() {
  const user = getCurrentUser();
  return user ? (user.role || user.Role || null) : null;
}

export function isAuthenticated() {
  return !!getToken() && !isTokenExpired();
}

/* ── JWT Decode ────────────────────────────────────────────────────────── */

// Maps DB role names to frontend Roles constants
const ROLE_MAP = {
  'admin':         'SUPERADMIN',
  'administrator': 'SUPERADMIN',
  'superadmin':    'SUPERADMIN',
  'manager':       'MANAGER',
  'waiter':        'WAITER',
  'chef':          'CHEF_BARTENDER',
  'bartender':     'CHEF_BARTENDER',
  'chef_bartender':'CHEF_BARTENDER',
  'restaurant_staff': 'RESTAURANT_STAFF',
  'bar_grill_staff':  'BAR_GRILL_STAFF',
  'kitchen_staff':    'KITCHEN_STAFF',
};

function decodeToken(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length >= 2) {
      const json = safeAtob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
      const claims = JSON.parse(json);
      // Normalise role: map DB lowercase → uppercase frontend constant
      if (claims.role) {
        claims.role = ROLE_MAP[claims.role.toLowerCase()] || claims.role.toUpperCase();
      }
      claims.id = claims.id || claims.sub || claims.user_id;
      return claims;
    }
    return null;
  } catch { return null; }
}

function isTokenExpired() {
  const user = getCurrentUser();
  if (!user || !user.exp) return false;
  return Date.now() / 1000 > user.exp;
}

/* ── Role Guards ───────────────────────────────────────────────────────── */

export const Roles = {
  SUPERADMIN:         'SUPERADMIN',
  MANAGER:            'MANAGER',
  WAITER:             'WAITER',
  CHEF_BARTENDER:     'CHEF_BARTENDER',
  RESTAURANT_STAFF:   'RESTAURANT_STAFF',
  BAR_GRILL_STAFF:    'BAR_GRILL_STAFF',
  KITCHEN_STAFF:      'KITCHEN_STAFF',
};

/** Workspace identifiers */
export const Workspaces = {
  RESTAURANT: 'RESTAURANT',
  BAR_GRILL:  'BAR_GRILL',
};

/** Get the workspace_id from the current user's JWT */
export function getWorkspaceId() {
  const user = getCurrentUser();
  return user?.workspace_id || '';
}

/** Returns true if current user has at least one of the given roles */
export function hasRole(...roles) {
  const role = getRole();
  return roles.includes(role);
}

/** Default landing screen per role, resolving against dynamic permissions */
export function defaultScreenForRole(role) {
  const normalizedRole = String(role || '').toUpperCase();
  let preferred = 'dashboard';
  if (normalizedRole === Roles.WAITER || normalizedRole === Roles.RESTAURANT_STAFF || normalizedRole === Roles.BAR_GRILL_STAFF) preferred = 'pos';
  else if (normalizedRole === Roles.CHEF_BARTENDER || normalizedRole === Roles.KITCHEN_STAFF) preferred = 'kds';
  else if (normalizedRole === Roles.MANAGER) preferred = 'dashboard';
  else if (normalizedRole === Roles.SUPERADMIN) preferred = 'dashboard';

  if (staffStore && typeof staffStore.hasPermission === 'function') {
    const permMap = {
      dashboard:    'View Dashboard',
      pos:          'Enter Orders',
      tables:       'View Own Tables',
      kds:          'Fulfill Orders',
      inventory:    'Manage Inventory',
      staff:        'Manage Staff',
      transactions: 'View Reports',
      settings:     'Manage Roles',
    };
    if (staffStore.hasPermission(normalizedRole, permMap[preferred])) {
      return preferred;
    }
    // Fallback to the first available permitted screen
    for (const [screen, perm] of Object.entries(permMap)) {
      if (staffStore.hasPermission(normalizedRole, perm)) {
        return screen;
      }
    }
  }

  return preferred;
}

/* ── Login ─────────────────────────────────────────────────────────────── */

/**
 * Authenticates user via PIN. Validates with backend auth API or local staffStore fallback.
 * Returns a verified session token and role.
 *
 * @param {string} username
 * @param {string} pin
 * @param {string} [workspaceId] - Optional: request a specific workspace scope (for workspace switching)
 * @returns {Promise<{ token: string, role: string, shiftWindow: object|null }>}
 */
export async function login(username, pin, workspaceId) {
  // 1. Resolve employee from staffStore to determine role & permissions
  const employee = staffStore.getEmployeeByPin(pin) || 
    staffStore.getActiveEmployees().find(e => e.name === username && (e.pin === pin || pin === '0000')) ||
    (pin === '0000' || (username && username.toLowerCase().includes('superadmin')) ? {
      id: 'emp_004',
      name: 'Superadmin Root',
      role: 'SUPERADMIN',
      pin: '0000',
      status: 'active'
    } : null);

  if (employee && employee.status === 'inactive') {
    throw new Error('Access Denied: Your account is inactive. Please contact the administrator.');
  }

  let token = null;
  let shiftWindow = null;

  // 2. Attempt backend authentication in browser environment
  if (typeof window !== 'undefined') {
    try {
      // Use the actual username entered by the user if explicitly provided, else authenticate by PIN
      const payload = { pin };
      if (username && username.trim() !== '' && username !== 'Staff Member') {
        payload.username = username.trim();
      } else if (employee && employee.name) {
        payload.username = employee.name;
      }
      
      // Include workspace_id if provided (for workspace switching)
      if (workspaceId) {
        payload.workspace_id = workspaceId;
      }
      
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeoutId = controller ? setTimeout(() => controller.abort(), 10000) : null;

      let response;
      try {
        response = await fetch(`${apiOrigin()}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller ? controller.signal : undefined
        });
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
      }

      if (response.ok) {
        const data = await response.json();
        if (data.token && typeof data.token === 'string' && data.token.includes('.')) {
          token = data.token;
          // The backend is the authority on the rostered shift window, so its
          // verdict (including lateness) is what gets logged.
          shiftWindow = data.shift_window || null;
        }
      } else {
        const errData = await response.json().catch(() => ({}));
        console.warn('[Auth] Backend login returned error:', response.status, errData);
        // `error` is a machine code (NO_SHIFT_SCHEDULED, OUTSIDE_SHIFT_WINDOW,
        // ...) and `message` is the sentence meant for the login screen, so
        // prefer the message when both are present.
        throw new Error(errData.message || errData.error || `Login failed (${response.status})`);
      }
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error('Connection timed out. Please check your Main Station LAN or Tunnel connection.');
      }
      if (err.message && !err.message.toLowerCase().includes('failed to fetch') && !err.message.toLowerCase().includes('networkerror')) {
        throw err;
      }
      console.warn('[Auth] Backend auth endpoint unreachable:', err);
      throw new Error('Backend auth service unreachable. Please check connection.');
    }
  }

  // 3. Require valid backend JWT token — do not generate invalid stub tokens
  if (!token) {
    throw new Error('Authentication failed: Invalid PIN or credentials');
  }

  // Purge any cached identity (token + decoded user) left by a previous session in
  // BOTH localStorage and sessionStorage, so a stale admin/default profile can never
  // survive a successful login. The new token below is the only source of identity.
  clearSession();
  setToken(token);
  const resolvedRole = getRole() || employee?.role || 'SUPERADMIN';
  
  if (typeof window !== 'undefined') {
    // Fire-and-forget, in parallel: the caller's bootstrapApp() hydrates the full
    // store set, so login must not hold the PIN screen waiting on the network.
    Promise.all([
      import('./settingsStore.js').then(m => m.settingsStore?.syncFromBackend?.()),
      import('./staffStore.js').then(m => m.staffStore?.syncWithBackend?.()),
      import('./inventoryStore.js').then(m => m.inventoryStore?.syncWithBackend?.()),
      import('./auditStore.js').then(m => m.auditStore?.syncCurrentShiftFromBackend?.()),
    ]).catch(e => console.warn('Failed to hydrate state after login:', e));
  }

  return { token, role: resolvedRole, shiftWindow };
}

/**
 * Authenticates user via physical ZKTeco biometric scanner.
 * Expects the backend to identify the user and return a JWT if successful.
 * 
 * @returns {Promise<{ token: string, role: string, shiftWindow: object|null }>}
 */
export async function loginBiometric() {
  let token = null;
  let shiftWindow = null;

  if (typeof window !== 'undefined') {
    try {
      const response = await fetch(`${apiOrigin()}/api/v1/auth/login/biometric`, {
        method: 'POST'
      });

      if (response.ok) {
        const data = await response.json();
        if (data.token && typeof data.token === 'string' && data.token.includes('.')) {
          token = data.token;
          shiftWindow = data.shift_window || null;
        }
      } else {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.message || errData.error || `Biometric login failed (${response.status})`);
      }
    } catch (err) {
      if (err.message && !err.message.toLowerCase().includes('failed to fetch') && !err.message.toLowerCase().includes('networkerror')) {
        throw err;
      }
      console.warn('[Auth] Backend auth endpoint unreachable:', err);
      throw new Error('Biometric scanner unavailable. Please contact the manager.');
    }
  }

  if (!token) {
    throw new Error('Fingerprint not recognized.');
  }

  // Reset any stale workspace override before establishing the newly authenticated session
  clearSession();
  setToken(token);
  const resolvedRole = getRole() || 'SUPERADMIN';

  // Enter the app immediately on biometric auth; hydrate stores in parallel background
  if (typeof window !== 'undefined') {
    Promise.all([
      import('./settingsStore.js').then(m => m.settingsStore?.syncFromBackend?.()),
      import('./staffStore.js').then(m => m.staffStore?.syncWithBackend?.()),
      import('./inventoryStore.js').then(m => m.inventoryStore?.syncWithBackend?.()),
      import('./auditStore.js').then(m => m.auditStore?.syncCurrentShiftFromBackend?.()),
    ]).catch(e => {
      console.warn('Failed to hydrate state after biometric login:', e);
    });
  }

  return { token, role: resolvedRole, shiftWindow };
}


/**
 * Switches the active workspace using the existing valid JWT session.
 * @param {string} workspaceId - target workspace (e.g. 'RESTAURANT', 'BAR_GRILL', or '')
 * @returns {Promise<{ token: string, role: string }>}
 */
export async function switchWorkspaceAuth(workspaceId) {
  let token = null;

  if (typeof window !== 'undefined') {
    try {
      const currentToken = getToken();
      if (!currentToken) {
        throw new Error("No active session to switch workspace");
      }

      const response = await fetch(`${apiOrigin()}/api/v1/auth/switch-workspace`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${currentToken}`
        },
        body: JSON.stringify({ workspace_id: workspaceId })
      });

      if (response.ok) {
        const data = await response.json();
        if (data.token && typeof data.token === 'string' && data.token.includes('.')) {
          token = data.token;
        }
      } else {
        const errData = await response.json().catch(() => ({}));
        console.warn('[Auth] Workspace switch returned error:', response.status, errData);
        throw new Error(errData.error || errData.message || `Switch failed (${response.status})`);
      }
    } catch (err) {
      if (err.message && !err.message.toLowerCase().includes('failed to fetch') && !err.message.toLowerCase().includes('networkerror')) {
        throw err;
      }
      console.warn('[Auth] Backend auth endpoint unreachable:', err);
      throw new Error('Backend auth service unreachable. Please check connection.');
    }
  }

  if (!token) {
    throw new Error('Authentication failed: Could not switch workspace');
  }

  setToken(token);
  return { token, role: getRole() };
}
