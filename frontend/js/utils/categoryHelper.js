/**
 * categoryHelper.js — Station and Category Resolution & Filtering
 * Supports 'ALL' | 'KITCHEN' | 'BAR' | 'GRILL'
 */

import { inventoryStore } from '../inventoryStore.js';

export const CATEGORIES = [
  { id: 'ALL',     label: 'All Categories', icon: 'apps' },
  { id: 'KITCHEN', label: 'Kitchen',        icon: 'soup_kitchen' },
  { id: 'BAR',     label: 'Bar',            icon: 'local_bar' },
  { id: 'GRILL',   label: 'Grill',          icon: 'outdoor_grill' },
];

/**
 * Resolves an item's category/station to 'KITCHEN' | 'BAR' | 'GRILL'
 * @param {object} item
 * @returns {'KITCHEN'|'BAR'|'GRILL'}
 */
export function resolveItemCategory(item) {
  if (!item) return 'KITCHEN';

  let rawEntity = String(item.entity || item.category || item.station || '');
  
  if (!rawEntity && item.id) {
    // Fallback lookup: If entity is missing (e.g. from historical backend data),
    // look it up in the loaded inventory store
    const invItem = inventoryStore.getById(item.id);
    if (invItem) {
      rawEntity = String(invItem.entity_id || invItem.entity || invItem.category || invItem.station || '');
    }
  }

  rawEntity = rawEntity.toUpperCase();

  if (rawEntity === 'BAR' || rawEntity.includes('BAR') || rawEntity.includes('BEVERAGE') || rawEntity.includes('DRINK') || rawEntity.includes('WINE') || rawEntity.includes('COCKTAIL') || rawEntity.includes('BEER')) {
    return 'BAR';
  }
  if (rawEntity === 'GRILL' || rawEntity.includes('GRILL') || rawEntity.includes('STEAK') || rawEntity.includes('BBQ') || rawEntity.includes('SUYA') || rawEntity.includes('BURGER') || rawEntity.includes('PATTY') || rawEntity.includes('RIB')) {
    return 'GRILL';
  }
  if (rawEntity === 'KITCHEN' || rawEntity === 'RESTAURANT' || rawEntity.includes('KITCHEN') || rawEntity.includes('SOUP') || rawEntity.includes('RICE')) {
    return 'KITCHEN';
  }

  // Fallback by item name analysis
  const name = String(item.name || item.itemName || '').toUpperCase();
  if (name.includes('NEGRONI') || name.includes('BEER') || name.includes('WINE') || name.includes('GIN') || name.includes('COCKTAIL') || name.includes('CHAPMAN') || name.includes('PALM WINE') || name.includes('PINT') || name.includes('IPA') || name.includes('LAGER') || name.includes('WHISKY') || name.includes('VODKA') || name.includes('RUM') || name.includes('TEQUILA') || name.includes('JUICE') || name.includes('WATER') || name.includes('SODA') || name.includes('TONIC')) {
    return 'BAR';
  }
  if (name.includes('TOMAHAWK') || name.includes('RIBEYE') || name.includes('STEAK') || name.includes('RIBS') || name.includes('BURGER') || name.includes('GRILL') || name.includes('SUYA') || name.includes('PATTY') || name.includes('ASPARAGUS SALAD') || name.includes('WINGS') || name.includes('SKEWER') || name.includes('BBQ')) {
    return 'GRILL';
  }

  return 'KITCHEN';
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
