/**
 * frontend/js/utils/themeTokens.js
 * Centralized Role & Status Theme Tokens for Light and Dark Modes
 * Enforces #4ACF8E for Waitstaff / Active states with high-contrast text pairs.
 */

export const ROLE_THEME_TOKENS = {
  WAITER: {
    name: 'WAITER',
    label: 'Waitstaff',
    accent: '#4ACF8E',
    light: {
      text: '#043A2B', // High-contrast dark green text for WCAG compliance
      badgeBg: 'rgba(74, 207, 142, 0.14)',
      badgeBorder: 'rgba(74, 207, 142, 0.35)',
      avatarBg: 'rgba(74, 207, 142, 0.18)',
      avatarText: '#043A2B',
      dotColor: '#4ACF8E',
    },
    dark: {
      text: '#4ACF8E',
      badgeBg: 'rgba(74, 207, 142, 0.15)',
      badgeBorder: 'rgba(74, 207, 142, 0.40)',
      avatarBg: 'rgba(74, 207, 142, 0.20)',
      avatarText: '#4ACF8E',
      dotColor: '#4ACF8E',
    }
  },
  MANAGER: {
    name: 'MANAGER',
    label: 'Manager',
    accent: '#FFB703',
    light: {
      text: '#78350F',
      badgeBg: 'rgba(255, 183, 3, 0.14)',
      badgeBorder: 'rgba(255, 183, 3, 0.35)',
      avatarBg: 'rgba(255, 183, 3, 0.18)',
      avatarText: '#78350F',
      dotColor: '#FFB703',
    },
    dark: {
      text: '#FFB703',
      badgeBg: 'rgba(255, 183, 3, 0.15)',
      badgeBorder: 'rgba(255, 183, 3, 0.40)',
      avatarBg: 'rgba(255, 183, 3, 0.20)',
      avatarText: '#FFB703',
      dotColor: '#FFB703',
    }
  },
  CHEF_BARTENDER: {
    name: 'CHEF_BARTENDER',
    label: 'Chef/Bartender',
    accent: '#FF6B35',
    light: {
      text: '#9A3412',
      badgeBg: 'rgba(255, 107, 53, 0.14)',
      badgeBorder: 'rgba(255, 107, 53, 0.35)',
      avatarBg: 'rgba(255, 107, 53, 0.18)',
      avatarText: '#9A3412',
      dotColor: '#FF6B35',
    },
    dark: {
      text: '#FF6B35',
      badgeBg: 'rgba(255, 107, 53, 0.15)',
      badgeBorder: 'rgba(255, 107, 53, 0.40)',
      avatarBg: 'rgba(255, 107, 53, 0.20)',
      avatarText: '#FF6B35',
      dotColor: '#FF6B35',
    }
  },
  SUPERADMIN: {
    name: 'SUPERADMIN',
    label: 'Superadmin',
    accent: '#B7C4FF',
    light: {
      text: '#1E3A8A',
      badgeBg: 'rgba(183, 196, 255, 0.20)',
      badgeBorder: 'rgba(183, 196, 255, 0.45)',
      avatarBg: 'rgba(183, 196, 255, 0.25)',
      avatarText: '#1E3A8A',
      dotColor: '#B7C4FF',
    },
    dark: {
      text: '#B7C4FF',
      badgeBg: 'rgba(183, 196, 255, 0.15)',
      badgeBorder: 'rgba(183, 196, 255, 0.40)',
      avatarBg: 'rgba(183, 196, 255, 0.20)',
      avatarText: '#B7C4FF',
      dotColor: '#B7C4FF',
    }
  }
};

/**
 * Get role token definition safely with fallback
 * @param {string} roleName
 * @returns {object}
 */
export function getRoleTokens(roleName) {
  const normalized = (roleName || '').toUpperCase().trim();
  if (normalized === 'WAITER' || normalized === 'WAITSTAFF') return ROLE_THEME_TOKENS.WAITER;
  if (normalized === 'MANAGER') return ROLE_THEME_TOKENS.MANAGER;
  if (normalized === 'CHEF_BARTENDER' || normalized === 'CHEF' || normalized === 'BARTENDER') return ROLE_THEME_TOKENS.CHEF_BARTENDER;
  if (normalized === 'SUPERADMIN' || normalized === 'ADMIN') return ROLE_THEME_TOKENS.SUPERADMIN;

  return {
    name: roleName,
    label: roleName,
    accent: '#9e8f78',
    light: {
      text: '#1E293B',
      badgeBg: 'rgba(158, 143, 120, 0.14)',
      badgeBorder: 'rgba(158, 143, 120, 0.35)',
      avatarBg: 'rgba(158, 143, 120, 0.18)',
      avatarText: '#1E293B',
      dotColor: '#9e8f78',
    },
    dark: {
      text: '#d5c4ab',
      badgeBg: 'rgba(158, 143, 120, 0.15)',
      badgeBorder: 'rgba(158, 143, 120, 0.40)',
      avatarBg: 'rgba(158, 143, 120, 0.20)',
      avatarText: '#d5c4ab',
      dotColor: '#9e8f78',
    }
  };
}
