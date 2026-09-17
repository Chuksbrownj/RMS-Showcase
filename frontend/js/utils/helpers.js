/**
 * utils/helpers.js — Shared utility helpers
 */

export function getInitials(name) {
  if (!name || typeof name !== 'string') return '??';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '??';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

/**
 * Consistently maps a staff member to a distinct color
 * @param {string} id 
 * @param {string} name 
 * @returns {string} hex color
 */
export function getStaffColor(id, name) {
  const palette = ['#FF6B35', '#4BDCA1', '#3A86FF', '#8338EC', '#FF006E', '#06D6A0', '#118AB2', '#EF476F', '#FFD166'];
  const key = id || name || 'unknown';
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = key.charCodeAt(i) + ((hash << 5) - hash);
  }
  const index = Math.abs(hash) % palette.length;
  return palette[index];
}

export function escapeHtml(unsafe) {
  if (!unsafe) return '';
  return String(unsafe)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
