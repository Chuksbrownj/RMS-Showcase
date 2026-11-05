/**
 * categoryHelper.js — Workspace Category Resolution & Filtering
 * Supports 'ALL' | 'RESTAURANT' | 'BAR_GRILL' | 'EXCLUSIVE'
 *
 * Kitchen is treated as fulfillment/production context, not as a business workspace.
 * For display/UI purposes, legacy kitchen-scoped items should resolve to Restaurant.
 */

import { inventoryStore } from '../inventoryStore.js';

export const CATEGORIES = [
  { id: 'ALL',       label: 'All Categories', icon: 'apps',          scope: 'ALL' },
  { id: 'FOOD',      label: 'Food',           icon: 'restaurant',    scope: 'RESTAURANT' },
  { id: 'DRINKS',    label: 'Drinks',         icon: 'local_cafe',    scope: 'RESTAURANT' },
  { id: 'BAR',       label: 'Bar',            icon: 'local_bar',     scope: 'BAR_GRILL' },
  { id: 'GRILL',     label: 'Grill',          icon: 'outdoor_grill', scope: 'BAR_GRILL' },
  { id: 'EXCLUSIVE', label: 'Exclusive',      icon: 'stars',         scope: 'ALL' },
];

/**
 * Resolves an item's category/workspace to 'FOOD' | 'DRINKS' | 'BAR' | 'GRILL' | 'EXCLUSIVE' | 'RAW_INGREDIENTS'
 * @param {object} item
 * @returns {string}
 */
export function resolveItemCategory(item) {
  if (!item) return 'FOOD'; // default

  let group = String(item.productGroup || item.product_group || '');

  if (!group && item.id) {
    if (typeof inventoryStore !== 'undefined') {
      const invItem = inventoryStore.getById(item.id);
      if (invItem) {
        group = String(invItem.productGroup || invItem.product_group || invItem.entity_id || invItem.entity || invItem.category || invItem.station || '');
      }
    }
  }

  if (!group) {
    group = String(item.entity || item.entity_id || item.category || item.station || '');
  }

  const rawGroup = group.toUpperCase();
  const entity = String(item.entity || item.entity_id || '').toUpperCase();
  const sku = String(item.sku || '').toUpperCase();
  const id = String(item.id || item.item_id || '').toLowerCase();

  // 0. Strict Ingredient Exclusion
  if (rawGroup === 'RAW_INGREDIENTS' || rawGroup === 'INGREDIENT' || rawGroup === 'RAW_INGREDIENT' || item.isRawIngredient || item.is_raw_ingredient) {
    return 'RAW_INGREDIENTS';
  }

  // 1. If explicitly marked as STANDARD or EXCLUSIVE, or entity is KITCHEN, or sku/id starts with EXCL
  if (rawGroup === 'STANDARD' || rawGroup === 'EXCLUSIVE' || rawGroup.includes('EXCLUSIVE') || entity === 'KITCHEN' || sku.startsWith('EXCL-') || id.startsWith('exclusive_')) {
    return 'EXCLUSIVE';
  }

  // 2. Direct mapping to exact product groups
  if (rawGroup === 'FOOD') return 'FOOD';
  if (rawGroup === 'DRINKS' || rawGroup === 'DRINK') return 'DRINKS';
  if (rawGroup === 'BAR') return 'BAR';
  if (rawGroup === 'GRILL') return 'GRILL';

  // 3. Fallback heuristics for legacy data
  if (rawGroup === 'BAR_GRILL' || rawGroup.includes('BEVERAGE') || rawGroup.includes('COCKTAIL') || rawGroup.includes('BEER')) {
    return 'BAR';
  }
  if (rawGroup.includes('GRILL') || rawGroup.includes('SUYA') || rawGroup.includes('BURGER') || rawGroup.includes('PATTY') || rawGroup.includes('RIB') || rawGroup.includes('BBQ') || rawGroup.includes('STEAK')) {
    return 'GRILL';
  }
  if (rawGroup === 'RESTAURANT' || rawGroup.includes('SOUP') || rawGroup.includes('RICE')) {
    return 'FOOD';
  }

  // 4. Fallback by item name analysis
  const name = String(item.name || item.itemName || '').toUpperCase();
  if (name.includes('7UP') || name.includes('COKE') || name.includes('PEPSI') || name.includes('SPRITE') || name.includes('FANTA') || name.includes('WATER') || name.includes('JUICE') || name.includes('SODA')) {
    return 'DRINKS';
  }
  if (name.includes('NEGRONI') || name.includes('BEER') || name.includes('WINE') || name.includes('GIN') || name.includes('COCKTAIL') || name.includes('CHAPMAN') || name.includes('PALM WINE') || name.includes('PINT') || name.includes('IPA') || name.includes('LAGER') || name.includes('WHISKY') || name.includes('VODKA') || name.includes('RUM') || name.includes('TEQUILA') || name.includes('TONIC')) {
    return 'BAR';
  }
  if (name.includes('TOMAHAWK') || name.includes('RIBEYE') || name.includes('STEAK') || name.includes('RIBS') || name.includes('BURGER') || name.includes('GRILL') || name.includes('SUYA') || name.includes('PATTY') || name.includes('ASPARAGUS SALAD') || name.includes('WINGS') || name.includes('SKEWER') || name.includes('BBQ')) {
    return 'GRILL';
  }

  // 5. Default
  return 'FOOD';
}

/**
 * Filters a list of transactions based on station category
 * @param {Array} transactions
 * @param {string} category ('ALL' | 'KITCHEN' | 'BAR' | 'GRILL')
 * @returns {Array}
 */
export function filterTransactionsByCategory(transactions, category = 'ALL') {
  if (!Array.isArray(transactions)) return [];
  if (!category || category === 'ALL') return transactions;

  return transactions.filter(tx => {
    const items = tx.items || [];
    return items.some(i => resolveItemCategory(i.item || i) === category);
  });
}

/**
 * Calculates financial & count metrics for a set of transactions filtered by category
 * @param {Array} transactions
 * @param {string} category
 * @returns {{ count: number, revenue: number, avgOrder: number, unprinted: number }}
 */
export function calculateCategoryMetrics(transactions, category = 'ALL') {
  const filteredTxs = filterTransactionsByCategory(transactions, category);

  if (category === 'ALL') {
    const count = filteredTxs.length;
    const revenue = filteredTxs.reduce((sum, tx) => sum + (tx.total || 0), 0);
    const avgOrder = count > 0 ? revenue / count : 0;
    const unprinted = filteredTxs.filter(tx => !tx.receiptPrinted).length;
    return {
      count,
      revenue: Number(revenue.toFixed(2)),
      avgOrder: Number(avgOrder.toFixed(2)),
      unprinted,
      filteredTxs
    };
  }

  let count = 0;
  let revenue = 0;
  let unprinted = 0;

  filteredTxs.forEach(tx => {
    const matchingItems = (tx.items || []).filter(i => resolveItemCategory(i.item || i) === category);
    if (matchingItems.length > 0) {
      count++;
      if (!tx.receiptPrinted) unprinted++;
      const catRevenue = matchingItems.reduce((sum, i) => {
        const price = i.price || i.item?.sellingPrice || i.item?.price || 0;
        const qty = i.qty || 1;
        return sum + (price * qty);
      }, 0);
      revenue += catRevenue;
    }
  });

  const avgOrder = count > 0 ? revenue / count : 0;
  return {
    count,
    revenue: Number(revenue.toFixed(2)),
    avgOrder: Number(avgOrder.toFixed(2)),
    unprinted,
    filteredTxs
  };
}
