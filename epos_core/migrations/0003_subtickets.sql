CREATE TABLE IF NOT EXISTS subtickets (
    sub_ticket_id   TEXT PRIMARY KEY,
    parent_order_id TEXT NOT NULL REFERENCES master_orders(order_id) ON DELETE CASCADE,
    entity_id       TEXT NOT NULL,
    status          TEXT NOT NULL,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subticket_items (
    id               TEXT PRIMARY KEY,
    sub_ticket_id    TEXT NOT NULL REFERENCES subtickets(sub_ticket_id) ON DELETE CASCADE,
    item_id          TEXT NOT NULL,
    entity_id        TEXT NOT NULL,
    name             TEXT NOT NULL,
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
    quantity         INTEGER NOT NULL CHECK (quantity > 0),
    notes            TEXT
);

CREATE INDEX IF NOT EXISTS idx_subtickets_parent_order ON subtickets(parent_order_id);
CREATE INDEX IF NOT EXISTS idx_subtickets_status ON subtickets(status);
