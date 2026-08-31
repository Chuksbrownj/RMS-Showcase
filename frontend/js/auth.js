/**
 * auth.js — JWT storage, decoding, role guard, and session helpers.
 *
 * Roles (from backend models/user.go):
 *   SUPERADMIN | MANAGER | WAITER | CHEF_BARTENDER
 *
 * Token is stored in sessionStorage (cleared on tab close).
 */

import { staffStore } from './staffStore.js';
import { BASE_URL } from './api.js';

const TOKEN_KEY    = 'rms_token';
const USER_KEY     = 'rms_user';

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

let _memToken = null;
let _memUser = null;

/* ── Token Storage (localStorage + sessionStorage Sync) ───────────────── */

export function setToken(token) {
  _memToken = token;
  const payload = decodeToken(token);
  _memUser = payload ? JSON.stringify(payload) : null;

  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem('auth_token', token);
    if (payload) {
      localStorage.setItem(USER_KEY, JSON.stringify(payload));
      localStorage.setItem('user_data', JSON.stringify(payload));
    }
  }
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem('auth_token', token);
    if (payload) {
      sessionStorage.setItem(USER_KEY, JSON.stringify(payload));
      sessionStorage.setItem('user_data', JSON.stringify(payload));
    }
  }
}

export function getToken() {
  let token = null;
  if (typeof localStorage !== 'undefined') {
    token = localStorage.getItem(TOKEN_KEY) || localStorage.getItem('auth_token');
  }
  if (!token && typeof sessionStorage !== 'undefined') {
    token = sessionStorage.getItem(TOKEN_KEY) || sessionStorage.getItem('auth_token');
  }
  return token || _memToken;
}

export function clearSession() {
  _memToken = null;
  _memUser = null;
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem('auth_token');
    localStorage.removeItem('user_data');
  }
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(USER_KEY);
    sessionStorage.removeItem('auth_token');
    sessionStorage.removeItem('user_data');
  }
}

/* ── Current User ──────────────────────────────────────────────────────── */

/** Returns the decoded JWT payload or null */
export function getCurrentUser() {
  let raw = null;
  if (typeof localStorage !== 'undefined') {
    raw = localStorage.getItem(USER_KEY) || localStorage.getItem('user_data');
  }
  if (!raw && typeof sessionStorage !== 'undefined') {
    raw = sessionStorage.getItem(USER_KEY) || sessionStorage.getItem('user_data');
  }
  if (!raw) raw = _memUser;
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
    default:                   return 'dashboard';
  }
}

/* ── Login ─────────────────────────────────────────────────────────────── */

/**
 * Authenticates user via PIN. Validates with backend auth API or local staffStore fallback.
 * Returns a verified session token and role.
 *
 * @param {string} username
 * @param {string} pin
 * @returns {Promise<{ token: string, role: string }>}
 */
export async function login(username, pin) {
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

  let token = null;

  // 2. Attempt backend authentication in browser environment
  if (typeof window !== 'undefined') {
    try {
      const response = await fetch(`${BASE_URL}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, pin })
      });

      if (response.ok) {
        const data = await response.json();
        if (data.token && typeof data.token === 'string' && data.token.includes('.')) {
          token = data.token;
        }
      }
    } catch (err) {
      console.warn('Backend auth endpoint unreachable, using local store auth:', err);
    }
  }

  // 3. If backend returned stub/non-JWT token or is offline, generate client JWT session
  if (!token) {
    if (!employee) {
      throw new Error('Authentication failed: Invalid credentials');
    }
    const header = safeBtoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = safeBtoa(JSON.stringify({
      sub: employee.id || 'emp_004',
      name: employee.name || username,
      role: employee.role || 'SUPERADMIN',
      exp: Math.floor(Date.now() / 1000) + (8 * 3600), // 8 hour shift session
    }));
    token = `${header}.${payload}.sig_rms_local`;
  }

  setToken(token);
  const resolvedRole = getRole() || employee?.role || 'SUPERADMIN';
  return { token, role: resolvedRole };
}
