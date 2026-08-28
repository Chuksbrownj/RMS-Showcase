/**
 * formatCurrency.js — High-Performance Global Currency Formatter Utility
 * 
 * Optimized for 60fps POS rendering:
 * 1. Module-level cached Intl.NumberFormat instance (avoids per-call instantiation).
 * 2. In-memory cached currency symbol updated via settingsStore subscription (zero localStorage / traversal overhead).
 */
import { settingsStore } from '../settingsStore.js';

// Pre-compiled, reusable NumberFormat singleton for maximum performance
const NUMBER_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// In-memory cache for active currency symbol
let cachedCurrencySymbol = '$';

try {
  cachedCurrencySymbol = settingsStore.getCurrencySymbol() || '$';
  settingsStore.subscribe((state) => {
    if (state && state.general && state.general.currencySymbol) {
      cachedCurrencySymbol = state.general.currencySymbol;
    }
  });
} catch {
  cachedCurrencySymbol = '$';
}

/**
 * Format a number or numeric string into currency format with active symbol.
 * @param {number|string} amount
 * @returns {string} e.g. "$1,234.50", "₦25,000.00", "€99.99"
 */
export const formatCurrency = (amount) => {
  const num = typeof amount === 'number'
    ? (Number.isFinite(amount) ? amount : 0)
    : (Number(amount) || 0);

  return `${cachedCurrencySymbol}${NUMBER_FORMATTER.format(num)}`;
};

/**
 * Directly retrieve active cached currency symbol without store overhead.
 */
export const getActiveCurrencySymbol = () => cachedCurrencySymbol;

export default formatCurrency;
