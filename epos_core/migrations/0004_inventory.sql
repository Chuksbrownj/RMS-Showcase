CREATE TABLE IF NOT EXISTS inventory_stock (
    item_id             TEXT PRIMARY KEY,
    entity_id           TEXT NOT NULL,
    name                TEXT NOT NULL,
    quantity            REAL NOT NULL CHECK (quantity >= 0),
    unit                TEXT NOT NULL,
    low_stock_threshold REAL NOT NULL CHECK (low_stock_threshold >= 0),
    updated_at          INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_inventory_stock_entity_id ON inventory_stock(entity_id);