PRAGMA foreign_keys = ON;

CREATE TABLE entities (
    id          TEXT PRIMARY KEY,          -- UUID v4
    name        TEXT NOT NULL,
    type        TEXT NOT NULL CHECK (type IN ('bar','grill','restaurant')),
    created_at  INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE users (
    id              TEXT PRIMARY KEY,
    entity_id       TEXT REFERENCES entities(id) ON DELETE CASCADE,
    username        TEXT NOT NULL UNIQUE,
    password_hash   TEXT NOT NULL,          -- Argon2id
    pin_hash        TEXT NOT NULL,          -- Argon2id (for overrides)
    role            TEXT NOT NULL CHECK (role IN ('administrator','manager','waiter','chef','bartender')),
    is_active       INTEGER NOT NULL DEFAULT 1,  -- boolean 0/1
    created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE items (
    id              TEXT PRIMARY KEY,
    entity_id       TEXT NOT NULL REFERENCES entities(id),
    name            TEXT NOT NULL,
    price_cents     INTEGER NOT NULL CHECK (price_cents >= 0),
    category        TEXT,
    is_available    INTEGER NOT NULL DEFAULT 1,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE orders (
    id              TEXT PRIMARY KEY,
    entity_id       TEXT NOT NULL REFERENCES entities(id),
    table_number    INTEGER,
    status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','sent','preparing','ready','closed','voided')),
    total_cents     INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
    created_by      TEXT NOT NULL REFERENCES users(id),
    created_at      INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE order_items (
    id              TEXT PRIMARY KEY,
    order_id        TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    item_id         TEXT NOT NULL REFERENCES items(id),
    quantity        INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
    notes           TEXT,                   -- sanitized
    created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE TABLE sync_queue (
    id              TEXT PRIMARY KEY,
    table_name      TEXT NOT NULL,          -- e.g., 'orders', 'order_items'
    operation       TEXT NOT NULL CHECK (operation IN ('INSERT','UPDATE')),
    payload         TEXT NOT NULL,          -- JSON as TEXT
    synced          INTEGER NOT NULL DEFAULT 0,  -- boolean 0/1
    retry_count     INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Indexes
CREATE INDEX idx_orders_entity_id ON orders(entity_id);
CREATE INDEX idx_sync_queue_synced ON sync_queue(synced);
CREATE INDEX idx_sync_queue_created_at ON sync_queue(created_at);
CREATE INDEX idx_order_items_order_id ON order_items(order_id);