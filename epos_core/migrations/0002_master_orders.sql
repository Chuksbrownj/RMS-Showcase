-- Durable representation of Go master orders. Kept separate from the original
-- entity-scoped order tables so existing local installations remain readable.
CREATE TABLE IF NOT EXISTS master_orders (
    order_id       TEXT PRIMARY KEY,
    source         TEXT NOT NULL,
    table_id       TEXT,
    subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
    tax_cents      INTEGER NOT NULL CHECK (tax_cents >= 0),
    total_cents    INTEGER NOT NULL CHECK (total_cents >= 0),
    status         TEXT NOT NULL,
    created_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS master_order_items (
    id               TEXT PRIMARY KEY,
    order_id         TEXT NOT NULL REFERENCES master_orders(order_id) ON DELETE CASCADE,
    item_id          TEXT NOT NULL,
    entity_id        TEXT NOT NULL,
    name             TEXT NOT NULL,
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
    quantity         INTEGER NOT NULL CHECK (quantity > 0),
    notes            TEXT
);

CREATE INDEX IF NOT EXISTS idx_master_orders_created_at ON master_orders(created_at);
CREATE INDEX IF NOT EXISTS idx_master_order_items_order_id ON master_order_items(order_id);
