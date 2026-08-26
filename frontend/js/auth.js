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
  sessionStorage.setItem(TOKEN_KEY, token);
  const payload = decodeToken(token);
  if (payload) sessionStorage.setItem(USER_KEY, JSON.stringify(payload));
}

export function getToken() {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function clearSession() {
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(USER_KEY);
}

/* ── Current User ──────────────────────────────────────────────────────── */

/** Returns the decoded JWT payload or null */
export function getCurrentUser() {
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

function decodeToken(token) {
  try {
    const [, payload] = token.split('.');
    const json = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    return JSON.parse(json);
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
  // Dev stub — map well-known PINs to roles
  const devUsers = {
    '1234': { role: Roles.WAITER,         name: 'Jenny W.',       user_id: 'u-001' },
    '5678': { role: Roles.CHEF_BARTENDER, name: 'Chef Marco',     user_id: 'u-002' },
    '9999': { role: Roles.MANAGER,        name: 'Manager Sam',    user_id: 'u-003' },
    '0000': { role: Roles.SUPERADMIN,     name: 'Superadmin Root', user_id: 'u-004' },
  };

  const match = devUsers[pin];
  if (!match) throw new Error('Invalid PIN');

  // Fabricate a signed-looking JWT (header.payload.signature — not cryptographically valid)
  const header  = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = btoa(JSON.stringify({
    ...match,
    exp: Math.floor(Date.now() / 1000) + 8 * 3600, // 8 hour shift
    iat: Math.floor(Date.now() / 1000),
  }));
  const token = `${header}.${payload}.dev-signature`;

  setToken(token);
  return { token, role: match.role };
}
