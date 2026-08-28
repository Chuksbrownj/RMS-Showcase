ALTER TABLE inventory_stock ADD COLUMN sku TEXT NOT NULL DEFAULT '';
ALTER TABLE inventory_stock ADD COLUMN cost_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (cost_price_cents >= 0);
ALTER TABLE inventory_stock ADD COLUMN selling_price_cents INTEGER NOT NULL DEFAULT 0 CHECK (selling_price_cents >= 0);
ALTER TABLE inventory_stock ADD COLUMN image TEXT NOT NULL DEFAULT '';
ALTER TABLE inventory_stock ADD COLUMN is_raw_ingredient INTEGER NOT NULL DEFAULT 0;
ALTER TABLE inventory_stock ADD COLUMN recipe_json TEXT NOT NULL DEFAULT '[]';