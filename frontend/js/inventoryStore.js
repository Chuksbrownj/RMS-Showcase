/**
 * inventoryStore.js — Central Inventory Management & Persistence
 * Manages items, raw ingredients, recipes, barcode/SKU mapping, and real-time stock depletion.
 */

import { deleteInventoryItem, listInventory, saveInventoryItem } from './api.js';

const STORAGE_KEY = 'rms_inventory_items';

const SEED_INVENTORY = [
  // ── Raw Ingredients ──
  {
    id: 'raw_patty_01',
    name: 'Prime Beef Patty (180g)',
    entity: 'GRILL',
    sku: 'RAW-PATTY-01',
    costPrice: 3.20,
    sellingPrice: 0,
    quantity: 45,
    minThreshold: 15,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1550547660-d9450f859349?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: true,
    recipe: []
  },
  {
    id: 'raw_bun_01',
    name: 'Artisan Brioche Buns',
    entity: 'GRILL',
    sku: 'RAW-BUN-01',
    costPrice: 0.55,
    sellingPrice: 0,
    quantity: 60,
    minThreshold: 20,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1586190848861-99aa4a171e90?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: true,
    recipe: []
  },
  {
    id: 'raw_gin_01',
    name: 'Artisanal Dry Gin',
    entity: 'BAR',
    sku: 'RAW-GIN-01',
    costPrice: 16.50,
    sellingPrice: 0,
    quantity: 14,
    minThreshold: 4,
    uom: 'L',
    image: 'https://images.unsplash.com/photo-1527061011665-3652c757a4d4?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: true,
    recipe: []
  },

  // ── Bar Menu Items ──
  {
    id: 'beer_pint_01',
    name: 'Craft IPA (Pint)',
    entity: 'BAR',
    sku: 'BAR-001-IPA',
    costPrice: 2.10,
    sellingPrice: 6.50,
    quantity: 48,
    minThreshold: 12,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1608270586620-248524c67de9?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: []
  },
  {
    id: 'cocktail_01',
    name: 'Midnight Negroni',
    entity: 'BAR',
    sku: 'BAR-002-NEG',
    costPrice: 4.20,
    sellingPrice: 14.00,
    quantity: 32,
    minThreshold: 8,
    uom: 'pcs',
    image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuCw7lq7O044v7CwARgEATF9rmyPZJRQ2hYpqyAeFZ8T95HiKKa8goZ3G6r0PhqJhpbYc_031pskaRoz89ybt3LP1sgmwU4j5LWK5SjS73LPN0HovzcbpPdcb02ImdYUWak6C5U3_28KToNg81CCbu_rcGPHmnSd_OArB4V6jnWqzL9kPmOoy2Arud-r6b-lNcxj3Y7EIUKYrXnXAbNAVekRrVSKYJqh-wublWc1o0iO8vqOBBPbBQkxkA',
    isRawIngredient: false,
    recipe: [
      { ingredientId: 'raw_gin_01', quantity: 0.05, uom: 'L' }
    ]
  },
  {
    id: 'soft_drink_01',
    name: 'San Pellegrino Sparkling',
    entity: 'BAR',
    sku: 'BAR-003-SP',
    costPrice: 1.10,
    sellingPrice: 4.00,
    quantity: 6, // Low stock demo
    minThreshold: 10,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1551024709-8f23befc6f87?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: []
  },
  {
    id: 'wine_01',
    name: 'Reserve Pinot Noir',
    entity: 'BAR',
    sku: 'BAR-004-PIN',
    costPrice: 8.50,
    sellingPrice: 16.00,
    quantity: 18,
    minThreshold: 5,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1510812431401-41d2bd2722f3?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: []
  },

  // ── Grill Menu Items ──
  {
    id: 'burger_classic',
    name: 'Truffle Angus Burger',
    entity: 'GRILL',
    sku: 'GRL-001-BGR',
    costPrice: 5.80,
    sellingPrice: 18.50,
    quantity: 24,
    minThreshold: 8,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: [
      { ingredientId: 'raw_patty_01', quantity: 1, uom: 'pcs' },
      { ingredientId: 'raw_bun_01', quantity: 1, uom: 'pcs' }
    ]
  },
  {
    id: 'grilled_ribs',
    name: 'Smoked Bourbon Ribs',
    entity: 'GRILL',
    sku: 'GRL-002-RIB',
    costPrice: 9.40,
    sellingPrice: 26.00,
    quantity: 14,
    minThreshold: 5,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1544025162-d76694265947?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: []
  },
  {
    id: 'grill_salad',
    name: 'Charred Caesar Salad',
    entity: 'GRILL',
    sku: 'GRL-003-SAL',
    costPrice: 2.90,
    sellingPrice: 9.50,
    quantity: 0, // Out of Stock demo
    minThreshold: 6,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1540420773420-3366772f4999?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: []
  },

  // ── Kitchen / Restaurant Menu Items ──
  {
    id: 'steak_250g',
    name: 'Dry-Aged Tomahawk (250g)',
    entity: 'RESTAURANT',
    sku: 'RES-001-STK',
    costPrice: 14.50,
    sellingPrice: 38.00,
    quantity: 16,
    minThreshold: 6,
    uom: 'pcs',
    image: 'https://lh3.googleusercontent.com/aida-public/AB6AXuCGOz9LP8hn595QIAZGmsBOv-Ot1EoH3UNtPofKGnP8uAY2WmtJ-WoHsJaJjbe0B6Te4PYvhmq7INvRJorWL8SbKMEYfoXTRIf_8zTa3iYZoROEDSoiHZzt2uv64bUP1KNIHDAGhA_VvL6XLhv2NVXQb1F9MA5zcHkPNkLowtLJWRZdRBwl8sVf0YUFZ_xKv9nL2CinDxZib7PJ4E79TTz_lNdgTaoqnWMZa7klNSU4sNiNcU3yStZggA',
    isRawIngredient: false,
    recipe: []
  },
  {
    id: 'pasta_bolognese',
    name: 'Wild Mushroom Tagliatelle',
    entity: 'RESTAURANT',
    sku: 'RES-002-PST',
    costPrice: 4.90,
    sellingPrice: 22.00,
    quantity: 20,
    minThreshold: 5,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1621996346565-e3d5d62817ee?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: []
  },
  {
    id: 'dessert_01',
    name: 'Dark Chocolate Fondant',
    entity: 'RESTAURANT',
    sku: 'RES-003-DST',
    costPrice: 3.10,
    sellingPrice: 11.00,
    quantity: 25,
    minThreshold: 8,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: []
  }
];

class InventoryStore {
  constructor() {
    this.listeners = new Set();
    this.items = this._load();
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(SEED_INVENTORY));
    }
    try {
      const data = localStorage.getItem(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch (err) {
      console.warn('[InventoryStore] Corrupted inventory state detected, resetting to seed defaults:', err);
      try { localStorage.removeItem(STORAGE_KEY); } catch (_) {}
    }
    this._save(SEED_INVENTORY);
    return JSON.parse(JSON.stringify(SEED_INVENTORY));
  }

  _save(items) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
      }
    } catch (err) {
      console.error('[InventoryStore] Error saving inventory to localStorage', err);
    }
  }

  _notify() {
    this._save(this.items);
    this.listeners.forEach(cb => {
      try { cb(this.items); } catch (e) { console.error(e); }
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getAll() {
    return [...this.items];
  }

  getItems() {
    return [...this.items];
  }

  getMenuItems() {
    return this.items.filter(i => !i.isRawIngredient);
  }

  getRawIngredients() {
    return this.items.filter(i => i.isRawIngredient);
  }

  getByEntity(entity) {
    return this.items.filter(i => i.entity === entity && !i.isRawIngredient);
  }

  getById(id) {
    return this.items.find(i => i.id === id);
  }

  getBySku(sku) {
    if (!sku) return null;
    const clean = sku.trim().toUpperCase();
    return this.items.find(i => i.sku && i.sku.toUpperCase() === clean);
  }

  async syncFromBackend() {
    const response = await listInventory();
    for (const record of response.items || []) {
      const item = this.getById(record.item_id);
      if (item) {
        item.name = record.name;
        item.entity = record.entity_id;
        item.quantity = record.quantity;
        item.minThreshold = record.low_stock_threshold;
        item.uom = record.unit;
        item.sku = record.sku || item.sku;
        item.costPrice = Number(record.cost_price_cents || 0) / 100;
        item.sellingPrice = Number(record.selling_price_cents || 0) / 100;
        item.image = record.image || item.image;
        item.isRawIngredient = Boolean(record.is_raw_ingredient);
        try {
          item.recipe = JSON.parse(record.recipe_json || '[]');
        } catch (_) {
          item.recipe = [];
        }
      } else {
        this.items.push({
          id: record.item_id,
          name: record.name,
          entity: record.entity_id,
          quantity: record.quantity,
          minThreshold: record.low_stock_threshold,
          uom: record.unit,
          costPrice: Number(record.cost_price_cents || 0) / 100,
          sellingPrice: Number(record.selling_price_cents || 0) / 100,
          sku: record.sku || record.item_id,
          isRawIngredient: record.entity_id === 'RAW',
          recipe: JSON.parse(record.recipe_json || '[]'),
          image: record.image || ''
        });
      }
    }
    this._notify();
  }

  _persist(item) {
    saveInventoryItem({
      item_id: item.id,
      entity_id: item.entity || 'RESTAURANT',
      name: item.name,
      quantity: Number(item.quantity) || 0,
      unit: item.uom || 'pcs',
      low_stock_threshold: Number(item.minThreshold) || 0,
      sku: item.sku || item.id,
      cost_price_cents: Math.round((Number(item.costPrice) || 0) * 100),
      selling_price_cents: Math.round((Number(item.sellingPrice) || 0) * 100),
      image: item.image || '',
      is_raw_ingredient: Boolean(item.isRawIngredient),
      recipe_json: JSON.stringify(Array.isArray(item.recipe) ? item.recipe : [])
    }).catch(err => console.warn('[InventoryStore] Backend save failed:', err));
  }

  saveItem(itemData) {
    const existingIndex = this.items.findIndex(i => i.id === itemData.id);
    let savedItem;
    if (existingIndex >= 0) {
      this.items[existingIndex] = { ...this.items[existingIndex], ...itemData };
      savedItem = this.items[existingIndex];
    } else {
      const newItem = {
        id: itemData.id || `inv_${Date.now()}`,
        name: itemData.name,
        entity: itemData.entity || 'RESTAURANT',
        sku: itemData.sku || `SKU-${Date.now().toString().slice(-6)}`,
        costPrice: Number(itemData.costPrice) || 0,
        sellingPrice: Number(itemData.sellingPrice) || 0,
        quantity: Number(itemData.quantity) || 0,
        minThreshold: Number(itemData.minThreshold) || 5,
        uom: itemData.uom || 'pcs',
        image: itemData.image || 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=400&auto=format&fit=crop&q=60',
        isRawIngredient: Boolean(itemData.isRawIngredient),
        recipe: Array.isArray(itemData.recipe) ? itemData.recipe : []
      };
      this.items.unshift(newItem);
      savedItem = newItem;
    }
    this._notify();
    this._persist(savedItem);
  }

  restock(id, amount) {
    const item = this.getById(id);
    if (!item) return false;
    item.quantity = Math.max(0, item.quantity + Number(amount));
    this._notify();
    this._persist(item);
    return true;
  }

  deleteItem(id) {
    this.items = this.items.filter(i => i.id !== id);
    this._notify();
    deleteInventoryItem(id).catch(err => console.warn('[InventoryStore] Backend delete failed:', err));
  }

  /**
   * Depletes inventory when an order is completed.
   * Handles composite ingredient deduction (recipes) as well as direct item stock deduction.
   * @param {Array<{ item: { id: string }, qty: number }>} orderItems
   */
  depleteOrder(orderItems) {
    if (!Array.isArray(orderItems)) return;

    for (const orderEntry of orderItems) {
      const targetId = orderEntry.item?.id || orderEntry.itemId;
      const orderedQty = Number(orderEntry.qty || orderEntry.quantity) || 1;
      
      const item = this.getById(targetId);
      if (!item) continue;

      // 1. Direct deduction
      item.quantity = Math.max(0, item.quantity - orderedQty);

      // 2. Composite recipe ingredient deduction
      if (Array.isArray(item.recipe) && item.recipe.length > 0) {
        for (const ingredientLink of item.recipe) {
          const rawItem = this.getById(ingredientLink.ingredientId);
          if (rawItem) {
            const deductAmt = Number(ingredientLink.quantity) * orderedQty;
            rawItem.quantity = Math.max(0, Number((rawItem.quantity - deductAmt).toFixed(3)));
          }
        }
      }
    }

    this._notify();
    for (const item of this.items) this._persist(item);
  }

  /** Calculate summary KPIs */
  getMetrics() {
    let totalItems = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;
    let totalValuation = 0;

    for (const item of this.items) {
      totalItems++;
      const val = (item.costPrice || 0) * (item.quantity || 0);
      totalValuation += val;

      if (item.quantity === 0) {
        outOfStockCount++;
      } else if (item.quantity <= (item.minThreshold || 5)) {
        lowStockCount++;
      }
    }

    return {
      totalItems,
      lowStockCount,
      outOfStockCount,
      totalValuation: totalValuation.toFixed(2)
    };
  }
}

export const inventoryStore = new InventoryStore();
