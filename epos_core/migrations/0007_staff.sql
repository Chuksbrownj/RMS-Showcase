-- Staff metadata table extends the existing `users` table.
-- The users table already has: id, username, password_hash, pin_hash, role, is_active.
-- This table adds: pay info, contact details, schedule preferences, avatar.
-- PINs are stored as Argon2 hashes in users.pin_hash (already seeded in 0001_initial.sql).

CREATE TABLE IF NOT EXISTS staff_metadata (
    user_id             TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    full_name           TEXT NOT NULL,
    email               TEXT NOT NULL DEFAULT '',
    phone               TEXT NOT NULL DEFAULT '',
    pay_type            TEXT NOT NULL DEFAULT 'Hourly'
                        CHECK (pay_type IN ('Hourly','Weekly','Biweekly','Monthly','Contract')),
    hourly_wage_cents   INTEGER NOT NULL DEFAULT 0 CHECK (hourly_wage_cents >= 0),
    start_date          TEXT NOT NULL DEFAULT '',
    date_of_birth       TEXT NOT NULL DEFAULT '',
    address             TEXT NOT NULL DEFAULT '',
    emergency_contact   TEXT NOT NULL DEFAULT '',
    emergency_phone     TEXT NOT NULL DEFAULT '',
    avatar_url          TEXT NOT NULL DEFAULT '',
    status              TEXT NOT NULL DEFAULT 'active'
                        CHECK (status IN ('active','inactive')),
    updated_at          INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_staff_metadata_status ON staff_metadata(status);

-- Seed staff metadata for the users already in 0001_initial.sql
INSERT OR IGNORE INTO staff_metadata
    (user_id, full_name, email, phone, pay_type, hourly_wage_cents, start_date, status)
VALUES
    ('u-001', 'Jenny Wilson',      'jenny@midnight.com',   '+1 555-0101', 'Hourly', 1450, '2025-03-15', 'active'),
    ('u-002', 'Marco Esposito',    'marco@midnight.com',   '+1 555-0102', 'Hourly', 1800, '2024-11-01', 'active'),
    ('u-003', 'Sam Okafor',        'sam@midnight.com',     '+1 555-0103', 'Hourly', 2200, '2024-06-20', 'active'),
    ('u-004', 'Superadmin Root',   'admin@midnight.com',   '+1 555-0000', 'Hourly', 2500, '2024-01-01', 'active');
