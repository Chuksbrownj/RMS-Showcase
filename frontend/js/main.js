/**
 * main.js — App Entry Point
 * Bootstraps router, WebSocket, and handles global UI (sidebar, header, toasts).
 */

import { initRouter, route, navigate } from './router.js';
import { ws } from './ws.js';
import { getCurrentUser, clearSession, Roles, isAuthenticated } from './auth.js';

// Screens
import { mountLogin }     from './screens/login.js';
import { mountPos }       from './screens/pos.js';
import { mountKds }       from './screens/kds.js';
import { mountCfd }       from './screens/cfd.js';
import { mountDashboard } from './screens/dashboard.js';
import { mountInventory } from './screens/inventory.js';
import { mountStaff }     from './screens/staff.js';
import { mountTables }    from './screens/tables.js';
import { mountSettings }  from './screens/settings.js';

/* ── Bootstrap ──────────────────────────────────────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  // 1. Setup Routes
  route('login',     mountLogin);
  route('pos',       mountPos,       [Roles.WAITER, Roles.MANAGER, Roles.SUPERADMIN]);
  route('kds',       mountKds,       [Roles.CHEF_BARTENDER, Roles.MANAGER, Roles.SUPERADMIN]);
  route('cfd',       mountCfd);      // Public/Display
  route('dashboard', mountDashboard, [Roles.MANAGER, Roles.SUPERADMIN]);
  route('inventory', mountInventory, [Roles.MANAGER, Roles.SUPERADMIN]);
  route('staff',     mountStaff,     [Roles.MANAGER, Roles.SUPERADMIN]);
  route('tables',    mountTables,    [Roles.WAITER, Roles.MANAGER, Roles.SUPERADMIN]);
  route('settings',  mountSettings,  [Roles.SUPERADMIN]);

  // 2. Init Router
  initRouter();

  // 3. Connect WS if logged in
  if (isAuthenticated()) {
    initRealtime();
  }
  
  // 4. Bind Global UI
  bindGlobalEvents();
  updateGlobalUI();
  
  // Re-run on hash change to update UI shell
  window.addEventListener('hashchange', () => {
    updateGlobalUI();
    if (isAuthenticated() && !ws.isConnected) initRealtime();
  });
});

/* ── Global UI State ────────────────────────────────────────────────────── */

function bindGlobalEvents() {
  document.getElementById('logout-btn').addEventListener('click', () => {
    clearSession();
    ws.disconnect();
    navigate('login');
  });

  // Mobile Bottom Nav
  document.querySelectorAll('.bottom-nav__item').forEach(el => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      const target = el.getAttribute('href').replace('#/', '');
      navigate(target);
    });
  });
}

function updateGlobalUI() {
  const isAuth = isAuthenticated();
  const hash = window.location.hash.replace(/^#\/?/, '') || 'login';
  
  const sidebar = document.getElementById('sidebar');
  const header = document.getElementById('top-header');
  const bottomNav = document.getElementById('bottom-nav');
  const appContainer = document.getElementById('app-container');

  // Hide shell elements for Login and CFD
  if (!isAuth || hash === 'cfd') {
    sidebar.style.display = 'none';
    header.style.display = 'none';
    header.classList.remove('header-with-sidebar');
    bottomNav.style.display = 'none';
    appContainer.classList.remove('canvas-with-sidebar');
    return;
  }

  // Show shell for POS, KDS, Dashboard
  sidebar.style.display = 'flex';
  header.style.display = 'flex';
  header.classList.add('header-with-sidebar');
  
  // Mobile nav logic (hide on desktop via CSS, but toggle active state here)
  document.querySelectorAll('.bottom-nav__item').forEach(link => {
    link.classList.toggle('bottom-nav__item--active', link.getAttribute('href') === `#/${hash}`);
  });

  // Desktop sidebar layout
  if (window.innerWidth >= 768) {
    appContainer.classList.add('canvas-with-sidebar');
  }

  // Update Header User Info
  const user = getCurrentUser();
  if (user) {
    document.getElementById('header-user-name').textContent = user.name;
    document.getElementById('header-user-role').textContent = user.role.replace('_', ' ');
  }

  // Live Clock
  updateClock();
  if (!window.clockInterval) {
    window.clockInterval = setInterval(updateClock, 1000);
  }
}

function updateClock() {
  const el = document.getElementById('header-clock');
  if (el) {
    const d = new Date();
    el.textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
}

/* ── Realtime ───────────────────────────────────────────────────────────── */

function initRealtime() {
  const user = getCurrentUser();
  if (!user) return;

  // Determine WS client type based on role/screen
  const typeMap = {
    [Roles.WAITER]: 'TABLET',
    [Roles.CHEF_BARTENDER]: 'KDS',
    [Roles.MANAGER]: 'DASHBOARD',
    [Roles.SUPERADMIN]: 'DASHBOARD'
  };

  const wsType = typeMap[user.role] || 'TABLET';
  ws.connect({ type: wsType, user_id: user.user_id });
}

/* ── Toasts ─────────────────────────────────────────────────────────────── */

export function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = `toast toast--${type}`;
  
  let icon = 'info';
  if (type === 'success') icon = 'check_circle';
  if (type === 'error') icon = 'error';

  el.innerHTML = `
    <span class="material-symbols-outlined">${icon}</span>
    <span>${message}</span>
  `;
  
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 300);
  }, 4000);
}
