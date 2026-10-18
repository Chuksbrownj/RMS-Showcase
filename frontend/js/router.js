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

// Navigation AbortController management
let currentNavAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;

export function getNavigationSignal() {
  if (!currentNavAbortController) {
    currentNavAbortController = new AbortController();
  }
  return currentNavAbortController.signal;
}
if (typeof window !== 'undefined') {
  window.getNavigationSignal = getNavigationSignal;
  window.abortCurrentNavigation = abortCurrentNavigation;
}

export function abortCurrentNavigation(reason = 'tab_switch') {
  if (currentNavAbortController) {
    try {
      currentNavAbortController.abort(reason);
    } catch (_) {}
  }
  currentNavAbortController = new AbortController();
  return currentNavAbortController.signal;
}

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
  abortCurrentNavigation(`navigate_to_${path}`);
  window.location.hash = `#/${path}`;
}

/** Update visual active state of navigation links immediately */
export function updateNavActiveState(baseRoute) {
  if (!baseRoute) return;
  document.querySelectorAll('.sidebar__nav-link[data-route]').forEach(link => {
    link.classList.toggle('sidebar__nav-link--active', link.dataset.route === baseRoute);
  });
  document.querySelectorAll('.bottom-nav__item').forEach(item => {
    const href = item.getAttribute('href') || '';
    const r = href.replace(/^#\/?/, '').split('?')[0].split('/')[0];
    item.classList.toggle('bottom-nav__item--active', r === baseRoute);
  });
}

let routeDebounceTimer = null;
let navGeneration = 0;
let isInitialBoot = true;
const ROUTE_DEBOUNCE_MS = 180; // Debounce window (150ms-250ms range)

function setupTabClickProtection() {
  if (typeof document === 'undefined') return;

  // Capture phase listener: on the very first touch/click event on any navigation link,
  // abort any in-flight requests from the previous tab immediately and update active indicators.
  document.addEventListener('click', (e) => {
    const navLink = e.target.closest('.sidebar__nav-link[data-route], .bottom-nav__item[href^="#/"], a[href^="#/"]');
    if (!navLink) return;

    // Skip special actions
    if (navLink.id === 'logout-btn' || navLink.id === 'mobile-logout-btn' || navLink.id === 'nav-cfd-btn') {
      return;
    }

    let targetRoute = navLink.dataset?.route;
    if (!targetRoute) {
      const href = navLink.getAttribute('href') || '';
      targetRoute = href.replace(/^#\/?/, '').split('?')[0].split('/')[0];
    }

    if (!targetRoute) return;

    // Immediately abort previous tab's pending fetches
    abortCurrentNavigation(`switched_to_${targetRoute}`);

    // Immediately reflect active styling on tabs so UI feels instant & responsive
    updateNavActiveState(targetRoute);
  }, true);
}

/** Bootstrap the router — call once at app startup. */
export function initRouter() {
  setupTabClickProtection();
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

  // Update visual active state immediately
  updateNavActiveState(baseRoute);

  // Abort any in-flight navigation fetches
  abortCurrentNavigation(`route_to_${baseRoute}`);

  const currentGen = ++navGeneration;

  // On initial app boot, execute immediately so app startup is instant
  if (isInitialBoot) {
    isInitialBoot = false;
    _executeMount(baseRoute, fullHash, matched, currentGen);
    return;
  }

  // Debounce rapid tab clicks (180ms)
  if (routeDebounceTimer) {
    clearTimeout(routeDebounceTimer);
  }

  routeDebounceTimer = setTimeout(() => {
    _executeMount(baseRoute, fullHash, matched, currentGen);
  }, ROUTE_DEBOUNCE_MS);
}

async function _executeMount(baseRoute, fullHash, matched, expectedGen) {
  if (expectedGen !== navGeneration) {
    return; // Navigation superceded by a newer tab switch
  }

  // Thread Yielding: yield to browser paint frame before performing heavy DOM rendering
  await new Promise(resolve => {
    requestAnimationFrame(() => {
      setTimeout(resolve, 0);
    });
  });

  if (expectedGen !== navGeneration) {
    return; // Superceded during thread yield
  }

  // Deactivate all screens
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('screen--active'));

  // Activate target screen
  const screenEl = document.getElementById(`screen-${baseRoute}`);
  if (screenEl) screenEl.classList.add('screen--active');

  const signal = getNavigationSignal();

  // Mount the screen safely
  try {
    matched.mountFn(screenEl, { baseRoute, fullHash, signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      console.debug(`[Router] Screen #${baseRoute} mount aborted`);
      return;
    }
    console.error(`[Router] Error mounting screen #${baseRoute}:`, err);
    renderScreenCrashFallback(screenEl, baseRoute, err);
  }

  // Ensure global UI shell elements (sidebar, top-header) adapt immediately to active route
  if (typeof window.updateGlobalUI === 'function') {
    window.updateGlobalUI();
  }

  // Update sidebar nav active state
  updateNavActiveState(baseRoute);
}
