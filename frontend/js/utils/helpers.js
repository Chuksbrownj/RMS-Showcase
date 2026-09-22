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
export function getCategoryColor(catName) {
  const c = String(catName || '').toUpperCase();
  if (c === 'FOOD' || c === 'RESTAURANT') {
    return { raw: '#10B981', bg: 'rgba(16,185,129,0.16)', border: 'rgba(16,185,129,0.35)', text: '#065F46' };
  } else if (c === 'DRINKS') {
    return { raw: '#3B82F6', bg: 'rgba(59,130,246,0.16)', border: 'rgba(59,130,246,0.35)', text: '#1E3A8A' };
  } else if (c === 'GRILL') {
    return { raw: '#F97316', bg: 'rgba(249,115,22,0.16)', border: 'rgba(249,115,22,0.35)', text: '#7C2D12' };
  } else if (c === 'BAR' || c === 'BAR_GRILL') {
    return { raw: '#F59E0B', bg: 'rgba(245,158,11,0.16)', border: 'rgba(245,158,11,0.35)', text: '#78350F' };
  } else if (c === 'EXCLUSIVE' || c === 'STANDARD') {
    return { raw: '#8B5CF6', bg: 'rgba(139,92,246,0.16)', border: 'rgba(139,92,246,0.35)', text: '#4C1D95' };
  } else {
    return { raw: '#6B7280', bg: 'rgba(107,114,128,0.16)', border: 'rgba(107,114,128,0.35)', text: '#1F2937' };
  }
}
