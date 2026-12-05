// utils/itemImage.js

// Palette used to give placeholder SVGs a consistent colour based on the
const PLACEHOLDER_COLORS = [
  '#FF6B6B', '#FFA94D', '#FFD43B', '#69DB7C',
  '#4DABF7', '#9775FA', '#F783AC', '#63E6BE',
  '#FF8C42', '#4FC3F7',
];

function _colorFor(name = '') {
  const idx = (name.charCodeAt(0) || 0) % PLACEHOLDER_COLORS.length;
  return PLACEHOLDER_COLORS[idx];
}

// Build a tiny inline SVG data-URI placeholder showing the item's initials.
export function itemPlaceholderSrc(name = '') {
  const color   = _colorFor(name);
  const initial = (name[0] || '?').toUpperCase();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80">
    <rect width="80" height="80" rx="8" fill="${color}22"/>
    <text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle"
          font-family="sans-serif" font-size="32" font-weight="700"
          fill="${color}">${initial}</text>
  </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

// Resolve an item's image field to a usable <img src> value.
export function resolveItemImage(image, name = '') {
  if (!image || image.trim() === '') return itemPlaceholderSrc(name);

  const s = image.trim();

  // Already a full URL or data URI
  if (s.startsWith('http') || s.startsWith('data:') || s.startsWith('blob:')) {
    return s;
  }

  // Bare Unsplash photo ID (starts with "photo-")
  if (s.startsWith('photo-')) {
    return `https://images.unsplash.com/${s}?auto=format&fit=crop&w=160&q=60`;
  }

  // Anything else (local upload path, relative URL, etc.)
  return s;
}

// Inline onerror handler string for use directly inside HTML templates.
export function imgErrorHandler(name = '') {
  const fallback = itemPlaceholderSrc(name).replace(/"/g, '&quot;');
  return `onerror="this.onerror=null;this.src='${fallback}'"`;
}
