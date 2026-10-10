import { isAuthenticated, defaultScreenForRole, getRole, hasRole, Roles } from './auth.js';
import { staffStore } from './staffStore.js';
import { renderScreenCrashFallback } from './errorBoundary.js';

export const ROUTE_PERMISSION_MAP = {
  pos:          'Enter Orders',
  tables:       'View Own Tables',
  kds:          'Fulfill Orders',
  dashboard:    'View Dashboard',
  inventory:    'Manage Inventory',
  staff:        null,
  transactions: 'View Reports',
  settings:     'Manage Roles',
  ai:           'Manage Settings', // Reuse a high-level permission or create one
  cfd:          null, // CFD display can run standalone
};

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
  if (hash !== 'login' && hash !== 'cfd' && !isAuthenticated()) {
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

  // Dynamic RBAC Permission Gate
  const userRole = getRole();
  const requiredPerm = ROUTE_PERMISSION_MAP[hash];
  if (requiredPerm && staffStore && typeof staffStore.hasPermission === 'function') {
    if (!staffStore.hasPermission(userRole, requiredPerm)) {
      console.warn(`[Router] Access Denied: Role '${userRole}' lacks permission '${requiredPerm}' for route #${hash}`);
      if (typeof window.showToast === 'function') {
        window.showToast(`Access Denied: You do not have permission to view ${hash.toUpperCase()}`, 'warning');
      }
      navigate(defaultScreenForRole(userRole));
      return;
    }
  }

  // Fallback Static Role gate (if route specified allowedRoles)
  if (matched.allowedRoles.length > 0 && !hasRole(...matched.allowedRoles) && (!requiredPerm || !staffStore.hasPermission(userRole, requiredPerm))) {
    if (typeof window.showToast === 'function') {
      window.showToast(`Access Denied: You do not have permission to view ${hash.toUpperCase()}`, 'warning');
    }
    navigate(defaultScreenForRole(userRole));
    return;
  }

  // Deactivate all screens
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('screen--active'));

  // Activate target screen
  const screenEl = document.getElementById(`screen-${hash}`);
  if (screenEl) screenEl.classList.add('screen--active');

  // Mount the screen safely
  try {
    matched.mountFn(screenEl);
  } catch (err) {
    console.error(`[Router] Error mounting screen #${hash}:`, err);
    renderScreenCrashFallback(screenEl, hash, err);
  }

  // Update sidebar nav active state
  document.querySelectorAll('.sidebar__nav-link').forEach(link => {
    link.classList.toggle('sidebar__nav-link--active', link.dataset.route === hash);
  });
}
