import { isAuthenticated, defaultScreenForRole, getRole, hasRole, Roles, getCurrentUser } from './auth.js';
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
  ai:           'Use UJ Assistant', // toggled per role in Staff > Roles & Permissions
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
  const urlParams = new URLSearchParams(window.location.search);
  const isCfdMode = urlParams.get('cfd') === '1' || urlParams.get('is_cfd') === '1' || urlParams.get('mode') === 'cfd';
  
  let fullHash = window.location.hash.replace(/^#\/?/, '');
  let baseRoute = fullHash.split('?')[0].split('/')[0];
  if (isCfdMode) {
    baseRoute = 'cfd';
    fullHash = 'cfd';
    if (window.location.hash !== '#/cfd') {
      window.location.hash = '#/cfd';
    }
  } else if (!baseRoute) {
    baseRoute = 'login';
    fullHash = 'login';
  }

  // Auth gate — unauthenticated users always go to login (CFD is public)
  if (baseRoute !== 'login' && baseRoute !== 'cfd' && !isAuthenticated()) {
    navigate('login');
    return;
  }

  // Already on login but authenticated → restore last route or redirect to role home
  if (baseRoute === 'login' && isAuthenticated() && !isCfdMode) {
    try {
      const savedRoute = localStorage.getItem('rms_current_route');
      if (savedRoute && savedRoute !== 'login' && savedRoute !== 'cfd') {
        const savedBase = savedRoute.split('?')[0].split('/')[0];
        if (routes[savedBase]) {
          window.location.hash = `#/${savedRoute}`;
          return;
        }
      }
    } catch (_) {}
    navigate(defaultScreenForRole(getRole()));
    return;
  }

  const matched = routes[baseRoute];
  if (!matched) { navigate('login'); return; }

  // Remember active screen across refreshes (persisting subtabs/query params)
  if (baseRoute !== 'login' && baseRoute !== 'cfd') {
    try {
      localStorage.setItem('rms_current_route', fullHash);
    } catch (_) {}
  }

  // Dynamic RBAC Permission Gate
  const userRole = getRole();
  const requiredPerm = ROUTE_PERMISSION_MAP[baseRoute];
  const curUser = getCurrentUser();
  const userId = curUser?.id || curUser?.sub || curUser?.user_id;
  const canAccess = (perm) => staffStore.hasStaffPermission(userId, userRole, perm);
  if (requiredPerm && staffStore && typeof staffStore.hasPermission === 'function') {
    if (!canAccess(requiredPerm)) {
      console.warn(`[Router] Access Denied: Role '${userRole}' lacks permission '${requiredPerm}' for route #${baseRoute}`);
      if (typeof window.showToast === 'function') {
        window.showToast(`Access Denied: You do not have permission to view ${baseRoute.toUpperCase()}`, 'warning');
      }
      navigate(defaultScreenForRole(userRole));
      return;
    }
  }

  // Fallback Static Role gate (if route specified allowedRoles)
  if (matched.allowedRoles.length > 0 && !hasRole(...matched.allowedRoles) && (!requiredPerm || !canAccess(requiredPerm))) {
    if (typeof window.showToast === 'function') {
      window.showToast(`Access Denied: You do not have permission to view ${baseRoute.toUpperCase()}`, 'warning');
    }
    navigate(defaultScreenForRole(userRole));
    return;
  }

  // Deactivate all screens
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('screen--active'));

  // Activate target screen
  const screenEl = document.getElementById(`screen-${baseRoute}`);
  if (screenEl) screenEl.classList.add('screen--active');

  // Mount the screen safely
  try {
    matched.mountFn(screenEl, { baseRoute, fullHash });
  } catch (err) {
    console.error(`[Router] Error mounting screen #${baseRoute}:`, err);
    renderScreenCrashFallback(screenEl, baseRoute, err);
  }

  // Ensure global UI shell elements (sidebar, top-header) adapt immediately to active route
  if (typeof window.updateGlobalUI === 'function') {
    window.updateGlobalUI();
  }

  // Update sidebar nav active state
  document.querySelectorAll('.sidebar__nav-link').forEach(link => {
    link.classList.toggle('sidebar__nav-link--active', link.dataset.route === baseRoute);
  });
}
