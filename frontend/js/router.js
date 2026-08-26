/**
 * router.js — Hash-based SPA router.
 * Routes: #/login  #/pos  #/kds  #/cfd  #/dashboard  #/inventory
 * Works without a server (file://) and with Go serving static files.
 */

import { isAuthenticated, defaultScreenForRole, getRole, hasRole, Roles } from './auth.js';

const routes = {};

/**
 * Define a route.
 * @param {string} path  e.g. 'login', 'pos', 'kds'
 * @param {Function} mountFn  called with the #screen-root element
 * @param {string[]} [allowedRoles]  empty = public
 */
export function route(path, mountFn, allowedRoles = []) {
  routes[path] = { mountFn, allowedRoles };
}

/** Navigate to a route programmatically. */
export function navigate(path) {
  window.location.hash = `#/${path}`;
}

/** Bootstrap the router — call once at app startup. */
export function initRouter() {
  window.addEventListener('hashchange', _handleRoute);
  _handleRoute(); // resolve current URL on load
}

/* ── Private ─────────────────────────────────────────────────────────── */

function _handleRoute() {
  const hash = window.location.hash.replace(/^#\/?/, '') || 'login';

  // Auth gate — unauthenticated users always go to login
  if (hash !== 'login' && !isAuthenticated()) {
    navigate('login');
    return;
  }

  // Already on login but authenticated → redirect to role home
  if (hash === 'login' && isAuthenticated()) {
    navigate(defaultScreenForRole(getRole()));
    return;
  }

  const matched = routes[hash];
  if (!matched) { navigate('login'); return; }

  // RBAC gate
  if (matched.allowedRoles.length > 0 && !hasRole(...matched.allowedRoles)) {
    navigate(defaultScreenForRole(getRole()));
    return;
  }

  // Deactivate all screens
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('screen--active'));

  // Activate target screen
  const screenEl = document.getElementById(`screen-${hash}`);
  if (screenEl) screenEl.classList.add('screen--active');

  // Mount the screen
  matched.mountFn(screenEl);

  // Update sidebar nav active state
  document.querySelectorAll('.sidebar__nav-link').forEach(link => {
    link.classList.toggle('sidebar__nav-link--active', link.dataset.route === hash);
  });
}
