/**
 * inventoryStore.js — Central Inventory Management & Persistence
 * Manages items, raw ingredients, recipes, barcode/SKU mapping, and real-time stock depletion.
 */

import { getInventory, upsertInventory, deleteInventory } from './api.js';
import { ws } from './ws.js';
import { isAuthenticated, getToken, getWorkspaceId, Workspaces } from './auth.js';
import { safeGetStorage, safeSetStorage, safeRemoveStorage } from './utils/storage.js';

const STORAGE_KEY = 'rms_inventory_items';

const SEED_INVENTORY = [
  // ── Raw Ingredients ──
  {
    id: 'raw_patty_01',
    name: 'Prime Beef Patty (180g)',
    entity: 'GRILL',
    sku: 'RAW-PATTY-01',
    costPrice: 3.20,
    sellingPrice: 4.80,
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
    sellingPrice: 0.85,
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
    sellingPrice: 24.75,
    quantity: 14,
    minThreshold: 4,
    uom: 'L',
    image: 'https://images.unsplash.com/photo-1527061011665-3652c757a4d4?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: true,
    recipe: []
  },
  {
    id: 'raw_tonic_01',
    name: 'Premium Tonic Water',
    entity: 'BAR',
    sku: 'RAW-TONIC-01',
    costPrice: 1.20,
    sellingPrice: 1.80,
    quantity: 48,
    minThreshold: 12,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: true,
    recipe: []
  },

  // ── Bar Menu Items ──
  {
    id: 'item_gintonic_01',
    name: 'UJ G&T Cocktail',
    entity: 'BAR',
    sku: 'ITEM-GT-01',
    costPrice: 2.50,
    sellingPrice: 12.00,
    quantity: 25,
    minThreshold: 8,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1551024506-0bccd828d307?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: [
      { ingredientId: 'raw_gin_01', quantity: 0.05, uom: 'L' },
      { ingredientId: 'raw_tonic_01', quantity: 1, uom: 'pcs' }
    ]
  },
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
    name: 'UJ Negroni',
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
    id: 'item_burger_01',
    name: 'Signature UJ Burger',
    entity: 'GRILL',
    sku: 'ITEM-BURGER-01',
    costPrice: 4.50,
    sellingPrice: 14.50,
    quantity: 30,
    minThreshold: 10,
    uom: 'pcs',
    image: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=400&auto=format&fit=crop&q=60',
    isRawIngredient: false,
    recipe: [
      { ingredientId: 'raw_patty_01', quantity: 1, uom: 'pcs' },
      { ingredientId: 'raw_bun_01', quantity: 1, uom: 'pcs' }
    ]
  },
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
    image: '/icon-192.png',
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
    this._isLoaded = Array.isArray(this.items) && this.items.length > 0;
    
    ws.on('INVENTORY_UPDATED', (payload) => this.handleRealtimeUpdate(payload));
  }

  async syncWithBackend(forceClear = false) {
    if (!isAuthenticated() || !getToken()) {
      this._isLoaded = true;
      return;
    }
    try {
      const data = await getInventory();
      // Backend returns { items: [...] } with backend field names
      const rawItems = data?.items || data;
      if (rawItems && Array.isArray(rawItems)) {
        const backendItems = rawItems.map(rec => this._fromBackend(rec));
        
        // When switching workspaces, atomically replace items without intermediate empty flicker
        if (forceClear) {
          this.items = [];
        }
        this.items = backendItems;
        this._isLoaded = true;
        console.log(`[InventoryStore] Synced ${this.items.length} items (workspace: ${getWorkspaceId() || 'global'})`);
        this._notify();
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        console.debug('[InventoryStore] syncWithBackend aborted due to tab switch');
        return;
      }
      console.warn('[InventoryStore] syncWithBackend failed:', err);
    } finally {
      this._isLoaded = true;
    }
  }

  handleRealtimeUpdate(payload) {
    if (!payload) return;
    if (payload.deleted_item_id) {
      const delId = payload.deleted_item_id;
      this.items = this.items.filter(i => i.id !== delId && i.item_id !== delId);
      this._notify();
    } else if (payload.deducted_item_id) {
      // Re-sync from backend to get consistent data
      this.syncWithBackend();
      return;
    } else if (payload.item_id || payload.id) {
      // WebSocket payload may arrive in backend format (item_id) or frontend format (id)
      const item = payload.item_id ? this._fromBackend(payload) : payload;
      const id = item.id || item.item_id;
      const index = this.items.findIndex(i => i.id === id || i.item_id === id);
      if (index >= 0) {
        this.items[index] = { ...this.items[index], ...item };
      } else {
        this.items.unshift(item);
      }
      this._notify();
    } else if (Array.isArray(payload)) {
      payload.forEach(p => {
        const item = p.item_id ? this._fromBackend(p) : p;
        const id = item.id || item.item_id;
        const index = this.items.findIndex(i => i.id === id || i.item_id === id);
        if (index >= 0) {
          this.items[index] = { ...this.items[index], ...item };
        } else {
          this.items.unshift(item);
        }
      });
      this._notify();
    }
  }

  _load() {
    if (typeof localStorage === 'undefined') {
      return JSON.parse(JSON.stringify(SEED_INVENTORY));
    }
    try {
      const data = safeGetStorage(STORAGE_KEY);
      if (data) {
        const parsed = JSON.parse(data);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const validItems = parsed.filter(item => item && typeof item === 'object');
          if (validItems.length > 0) {
            // Normalize and fix any items with missing/0 prices from old localStorage data
            return validItems.map(item => {
              // Handle legacy field names: 'price' → 'sellingPrice', 'cost' → 'costPrice'
              if ((!item.sellingPrice || item.sellingPrice <= 0) && item.price > 0) {
                item.sellingPrice = item.price;
              }
              if ((!item.costPrice || item.costPrice <= 0) && item.cost > 0) {
                item.costPrice = item.cost;
              }
              // Auto-calculate selling price from cost if missing
              if ((!item.sellingPrice || item.sellingPrice <= 0) && !item.isRawIngredient && item.productGroup !== 'RAW_INGREDIENTS') {
                item.sellingPrice = item.costPrice > 0
                  ? Math.round(item.costPrice * 1.5 * 100) / 100
                  : 1.00;
              }
              if (!item.costPrice || item.costPrice <= 0) {
                item.costPrice = 0.50;
              }
              // Ensure IDs exist
              if (!item.id && item.item_id) item.id = item.item_id;
              if (!item.item_id && item.id) item.item_id = item.id;
              return item;
            });
          }
        }
      }
    } catch (err) {
      console.warn('[InventoryStore] Corrupted inventory state detected, resetting to seed defaults:', err);
      try { safeRemoveStorage(STORAGE_KEY); } catch (_) {}
    }
    this._save(SEED_INVENTORY);
    return JSON.parse(JSON.stringify(SEED_INVENTORY));
  }

  _save(items) {
    try {
      if (typeof localStorage !== 'undefined') {
        safeSetStorage(STORAGE_KEY, JSON.stringify(items));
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
    return this.items.filter(i => !i.isRawIngredient && i.sellingPrice > 0);
  }

  getRawIngredients() {
    return this.items.filter(i =>
      i.isRawIngredient ||
      (i.productGroup || i.product_group || '') === 'RAW_INGREDIENTS'
    );
  }

  getByEntity(entity) {
    return this.items.filter(i => i.entity === entity && !i.isRawIngredient);
  }

  /**
   * Get menu items for the current workspace.
   * Shows workspace-specific items + EXCLUSIVE items.
   * @param {string} workspaceId - Optional workspace ID (defaults to current user's workspace)
   * @returns {Array} Filtered menu items
   */
  getByWorkspace(workspaceId) {
    const ws = workspaceId || getWorkspaceId();
    if (!ws || ws.toUpperCase() === 'ALL' || ws.toUpperCase() === 'GLOBAL') {
      // No workspace context or global/ALL: return all menu items
      return this.getMenuItems();
    }
    const wsUpper = ws.toUpperCase();
    return this.items.filter(i => {
      if (i.isRawIngredient) return false;
      const itemPrice = i.sellingPrice || i.price || 0;
      if (itemPrice <= 0) return false;

      const explicitPg = (i.productGroup || i.product_group || '').toUpperCase();
      if (explicitPg === 'RAW_INGREDIENTS') return false;
      const entity = (i.entity || i.entity_id || '').toUpperCase();
      const sku = (i.sku || '').toUpperCase();
      const id = String(i.id || i.item_id || '').toLowerCase();
      // STANDARD / EXCLUSIVE items appear in all workspace POS views
      if (explicitPg === 'STANDARD' || explicitPg === 'EXCLUSIVE' || entity === 'KITCHEN' || sku.startsWith('EXCL-') || id.startsWith('exclusive_')) return true;

      const pg = explicitPg || (this.getProductGroup(i) || '').toUpperCase();
      const itemWs = (i.workspace_id || i.workspace || '').toUpperCase();

      // Explicit workspace ID match
      if (itemWs === wsUpper) return true;

      // Map workspace to its product groups and entities
      if (wsUpper === 'RESTAURANT') {
        if (pg === 'FOOD' || pg === 'DRINKS' || pg === 'RESTAURANT') return true;
        if (entity === 'RESTAURANT' || entity === 'KITCHEN') return true;
        return false;
      }

      if (wsUpper === 'BAR_GRILL') {
        if (pg === 'BAR' || pg === 'GRILL' || pg === 'DRINKS') return true;
        if (entity === 'BAR' || entity === 'GRILL') return true;
        return false;
      }

      return entity === wsUpper;
    });
  }

  /**
   * Get product group for an item.
   * Maps entity to product group if not explicitly set.
   */
  getProductGroup(item) {
    if (!item) return 'STANDARD';
    const entity = (item.entity || item.entity_id || '').toUpperCase();
    const sku = (item.sku || '').toUpperCase();
    const id = String(item.id || item.item_id || '').toLowerCase();
    if (entity === 'KITCHEN' || sku.startsWith('EXCL-') || id.startsWith('exclusive_')) return 'STANDARD';
    if (item.productGroup) return item.productGroup;
    if (item.product_group) return item.product_group;
    // Fallback: infer from entity
    if (entity === 'RESTAURANT') return 'FOOD';
    if (entity === 'BAR') return 'BAR';
    if (entity === 'GRILL') return 'GRILL';
    return 'STANDARD';
  }

  getById(id) {
    return this.items.find(i => i.id === id || i.item_id === id);
  }

  getBySku(sku) {
    if (!sku) return null;
    const clean = sku.trim().toUpperCase();
    return this.items.find(i => i.sku && i.sku.toUpperCase() === clean);
  }

  /** Transform frontend-friendly field names → Go backend JSON tags */
  _toBackend(item) {
    const itemId = item.id || item.item_id || `inv_${Date.now()}`;
    return {
      id: itemId,
      item_id: itemId,
      entity_id: item.entity || item.entity_id || 'RESTAURANT',
      product_group: item.productGroup || item.product_group || '',
      name: item.name || '',
      quantity: Number(item.quantity) || 0,
      unit: item.uom || item.unit || 'pcs',
      low_stock_threshold: Number(item.minThreshold || item.low_stock_threshold) || 5,
      sku: item.sku || '',
      cost_price_cents: Math.round((Number(item.costPrice || item.cost_price_cents / 100) || 0) * 100),
      selling_price_cents: Math.round((Number(item.sellingPrice || item.selling_price_cents / 100) || 0) * 100),
      image: item.image || '',
      is_raw_ingredient: !!item.isRawIngredient,
      recipe_json: Array.isArray(item.recipe) ? JSON.stringify(item.recipe) : (item.recipe_json || '[]'),
      workspace_id: item.workspace_id || '',
    };
  }

  /** Transform backend JSON tags → frontend-friendly field names */
  _fromBackend(rec) {
    let recipe = [];
    try {
      recipe = rec.recipe_json ? JSON.parse(rec.recipe_json) : [];
    } catch (_) {}
    const costCents = rec.cost_price_cents || 0;
    let sellCents = rec.selling_price_cents || 0;
    // Ensure selling price is reasonable — fallback to cost + 50% margin if missing on sellable items
    if (sellCents <= 0 && costCents > 0 && !rec.is_raw_ingredient) {
      sellCents = Math.round(costCents * 1.5);
    }
    return {
      id: rec.item_id,
      item_id: rec.item_id,
      entity: rec.entity_id,
      productGroup: rec.product_group || '',
      product_group: rec.product_group || '',
      name: rec.name,
      quantity: rec.quantity,
      uom: rec.unit,
      minThreshold: rec.low_stock_threshold,
      sku: rec.sku,
      costPrice: costCents / 100,
      sellingPrice: sellCents / 100,
      image: rec.image,
      isRawIngredient: !!rec.is_raw_ingredient,
      workspace_id: rec.workspace_id || '',
      lastRestocked: rec.last_restocked || '',
      recipe,
    };
  }

  async saveItem(itemData) {
    const id = itemData.id || itemData.item_id || `inv_${Date.now()}`;
    const existingIndex = this.items.findIndex(i => i.id === id || i.item_id === id);
    let target = { ...itemData, id, item_id: id };
    if (existingIndex >= 0) {
      target = { ...this.items[existingIndex], ...itemData, id, item_id: id };
      this.items[existingIndex] = target;
    } else {
      this.items.unshift(target);
    }

    target.costPrice = Number(target.costPrice) || 0;
    target.sellingPrice = Number(target.sellingPrice) || 0;
    target.quantity = Number(target.quantity) || 0;
    target.minThreshold = Number(target.minThreshold) || 5;

    // Persist to local cache immediately & notify all UI screens
    this._notify();

    const backendPayload = this._toBackend(target);
    try {
      await upsertInventory(backendPayload);
      await this.syncWithBackend();
    } catch(err) {
      console.error('[InventoryStore] saveItem to backend failed', err);
      throw err;
    }
  }

  async restock(id, amount) {
    const item = this.getById(id);
    if (!item) throw new Error('Item not found');
    const newQty = Math.max(0, (Number(item.quantity) || 0) + Number(amount));
    const updatedItem = { ...item, quantity: newQty };
    const backendPayload = this._toBackend(updatedItem);
    try {
      await upsertInventory(backendPayload);
      await this.syncWithBackend();
      return true;
    } catch(err) {
      console.error('[InventoryStore] restock failed', err);
      throw err;
    }
  }

  async deleteItem(id) {
    try {
      await deleteInventory(id);
      this.items = this.items.filter(i => i.id !== id && i.item_id !== id);
      this._notify();
    } catch(err) {
      console.error('[InventoryStore] deleteItem failed', err);
      throw err;
    }
  }

  /**
   * Depletes inventory when an order is completed.
   * Handles composite ingredient deduction (recipes) as well as direct item stock deduction.
   * @param {Array<{ item: { id: string }, qty: number }>} orderItems
   */

  restoreOrder(orderItems) {
    if (!Array.isArray(orderItems)) return;
    for (const orderEntry of orderItems) {
      const targetId = orderEntry.item?.id || orderEntry.itemId;
      const orderedQty = Number(orderEntry.qty || orderEntry.quantity) || 1;
      
      const item = this.getById(targetId);
      if (!item) continue;

      // 1. Direct restore
      item.quantity = item.quantity + orderedQty;

      // 2. Composite recipe ingredient restore
      if (Array.isArray(item.recipe) && item.recipe.length > 0) {
        for (const ingredientLink of item.recipe) {
          const ingId = ingredientLink.ingredientId || ingredientLink.ingredient_id;
          const reqAmt = ingredientLink.quantity || ingredientLink.amount_required || 1;
          const ing = this.getById(ingId);
          if (ing) {
            ing.quantity = ing.quantity + (reqAmt * orderedQty);
          }
        }
      }
    }
    
    // Broadcast updates
    this._save(this.items);
    this._notify();
  }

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

      if (item.quantity <= 0) {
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

  isLoaded() {
    return this._isLoaded || (Array.isArray(this.items) && this.items.length > 0);
  }
}

export const inventoryStore = new InventoryStore();
