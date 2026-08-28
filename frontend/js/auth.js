/**
 * auth.js — JWT storage, decoding, role guard, and session helpers.
 *
 * Roles (from backend models/user.go):
 *   SUPERADMIN | MANAGER | WAITER | CHEF_BARTENDER
 *
 * Token is stored in sessionStorage (cleared on tab close).
 */

const TOKEN_KEY    = 'rms_token';
const USER_KEY     = 'rms_user';

/* ── Token Storage ─────────────────────────────────────────────────────── */

export function setToken(token) {
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.setItem(TOKEN_KEY, token);
    const payload = decodeToken(token);
    if (payload) sessionStorage.setItem(USER_KEY, JSON.stringify(payload));
  }
}

export function getToken() {
  return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(TOKEN_KEY) : null;
}

export function clearSession() {
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
  }
}

/* ── Current User ──────────────────────────────────────────────────────── */

/** Returns the decoded JWT payload or null */
export function getCurrentUser() {
  if (typeof sessionStorage === 'undefined') return null;
  const raw = sessionStorage.getItem(USER_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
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
  'administrator': 'SUPERADMIN',
  'superadmin':    'SUPERADMIN',
  'manager':       'MANAGER',
  'waiter':        'WAITER',
  'chef':          'CHEF_BARTENDER',
  'bartender':     'CHEF_BARTENDER',
  'chef_bartender':'CHEF_BARTENDER',
};

function decodeToken(token) {
  try {
    const [, payload] = token.split('.');
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const claims = JSON.parse(json);
    // Normalise role: map DB lowercase → uppercase frontend constant
    if (claims.role) {
      claims.role = ROLE_MAP[claims.role.toLowerCase()] || claims.role.toUpperCase();
    }
    return claims;
  } catch { return null; }
}

function isTokenExpired() {
  const user = getCurrentUser();
  if (!user || !user.exp) return false;
  return Date.now() / 1000 > user.exp;
}

/* ── Role Guards ───────────────────────────────────────────────────────── */

export const Roles = {
  SUPERADMIN:      'SUPERADMIN',
  MANAGER:         'MANAGER',
  WAITER:          'WAITER',
  CHEF_BARTENDER:  'CHEF_BARTENDER',
};

/** Returns true if current user has at least one of the given roles */
export function hasRole(...roles) {
  const role = getRole();
  return roles.includes(role);
}

/** Default landing screen per role */
export function defaultScreenForRole(role) {
  switch (role) {
    case Roles.SUPERADMIN:     return 'dashboard';
    case Roles.MANAGER:        return 'dashboard';
    case Roles.WAITER:         return 'pos';
    case Roles.CHEF_BARTENDER: return 'kds';
    default:                   return 'login';
  }
}

/* ── Login (mock — replace with real endpoint when auth API is ready) ──── */

/**
 * Simulates PIN-based login. In production this POSTs to the auth endpoint.
 * Returns a fake JWT with role embedded for UI routing during development.
 *
 * @param {string} username
 * @param {string} pin
 * @returns {Promise<{ token: string, role: string }>}
 */
export async function login(username, pin) {
  const response = await fetch('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, pin })
  });

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || 'Authentication failed');
  }

  const data = await response.json();
  if (!data.token) {
    throw new Error('No token returned');
  }

  setToken(data.token);
  return { token: data.token, role: getRole() };
}
