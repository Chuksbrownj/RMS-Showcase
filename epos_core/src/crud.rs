use crate::db::Db;
use crate::error::CoreError;
use crate::models::{
    InventoryRecord, MasterOrderItemRecord, MasterOrderRecord, Order, OrderItem, SubTicketRecord,
    User,
};
use rusqlite::{params, Transaction};
use serde_json::json;
use uuid::Uuid;

/// Helper to insert a row into sync_queue within the same transaction.
fn enqueue_sync(
    tx: &Transaction,
    table_name: &str,
    operation: &str,
    payload: &str,
) -> Result<(), CoreError> {
    let id = Uuid::new_v4().to_string();
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    tx.execute(
        "INSERT INTO sync_queue (id, table_name, operation, payload, synced, retry_count, created_at)
         VALUES (?1, ?2, ?3, ?4, 0, 0, ?5)",
        params![id, table_name, operation, payload, created_at],
    )?;
    Ok(())
}

/// Insert a new order along with its items in a single transaction.
/// Writes to sync_queue for both the order and each order item.
pub fn insert_order_with_items(
    db: &Db,
    order: &Order,
    items: &[OrderItem],
) -> Result<(), CoreError> {
    let mut conn = db.lock().unwrap();
    let tx = conn.transaction()?;

    tx.execute(
        "INSERT INTO orders (id, entity_id, table_number, status, total_cents, created_by, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            order.id,
            order.entity_id,
            order.table_number,
            order.status,
            order.total_cents,
            order.created_by,
            order.created_at,
            order.updated_at,
        ],
    )?;

    let order_payload = serde_json::to_string(&order)?;
    enqueue_sync(&tx, "orders", "INSERT", &order_payload)?;

    for item in items {
        tx.execute(
            "INSERT INTO order_items (id, order_id, item_id, quantity, unit_price_cents, notes, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                item.id,
                item.order_id,
                item.item_id,
                item.quantity,
                item.unit_price_cents,
                item.notes,
                item.created_at,
            ],
        )?;

        let item_payload = serde_json::to_string(item)?;
        enqueue_sync(&tx, "order_items", "INSERT", &item_payload)?;
    }

    tx.commit()?;
    Ok(())
}

/// Update an order's status and updated_at, and enqueue sync.
pub fn update_subticket_status(
    db: &Db,
    order_id: &str,
    sub_ticket_id: &str,
    new_status: &str,
) -> Result<(), CoreError> {
    let mut conn = db.lock().unwrap();
    let tx = conn.transaction()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    tx.execute(
        "UPDATE subtickets SET status = ?1, updated_at = ?2 WHERE sub_ticket_id = ?3 AND parent_order_id = ?4",
        params![new_status, now.to_string(), sub_ticket_id, order_id],
    )?;
    if tx.changes() != 1 {
        return Err(CoreError::General("sub-ticket not found for order".into()));
    }

    let payload = json!({
        "id": sub_ticket_id,
        "order_id": order_id,
        "status": new_status,
        "updated_at": now,
    })
    .to_string();
    enqueue_sync(&tx, "subtickets", "UPDATE", &payload)?;

    tx.commit()?;
    Ok(())
}

/// Example: insert a new user (with hashed credentials already provided).
pub fn insert_user(db: &Db, user: &User) -> Result<(), CoreError> {
    let mut conn = db.lock().unwrap();
    let tx = conn.transaction()?;

    tx.execute(
        "INSERT INTO users (id, entity_id, username, password_hash, pin_hash, role, is_active, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            user.id,
            user.entity_id,
            user.username,
            user.password_hash,
            user.pin_hash,
            user.role,
            user.is_active as i32,
            user.created_at,
        ],
    )?;

    let payload = serde_json::to_string(user)?;
    enqueue_sync(&tx, "users", "INSERT", &payload)?;

    tx.commit()?;
    Ok(())
}

fn currency_to_cents(amount: f64) -> Result<i64, CoreError> {
    if !amount.is_finite() || amount < 0.0 {
        return Err(CoreError::General(
            "currency value must be finite and non-negative".into(),
        ));
    }
    let cents = (amount * 100.0).round();
    if cents > i64::MAX as f64 {
        return Err(CoreError::General("currency value is too large".into()));
    }
    Ok(cents as i64)
}

/// Persist the Go master-order payload atomically using its own durable schema.
pub fn insert_master_order(db: &Db, order: &MasterOrderRecord) -> Result<(), CoreError> {
    if order.order_id.trim().is_empty() || order.items.is_empty() {
        return Err(CoreError::General(
            "order ID and at least one item are required".into(),
        ));
    }

    let mut conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let tx = conn.transaction()?;
    tx.execute(
        "INSERT INTO master_orders (order_id, source, table_id, subtotal_cents, tax_cents, total_cents, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            order.order_id,
            order.source,
            order.table_id,
            currency_to_cents(order.subtotal)?,
            currency_to_cents(order.tax)?,
            currency_to_cents(order.total)?,
            order.status,
            order.created_at,
        ],
    )?;

    for (index, item) in order.items.iter().enumerate() {
        if item.item_id.trim().is_empty() || item.entity_id.trim().is_empty() || item.quantity <= 0
        {
            return Err(CoreError::General(
                "order item has invalid required fields".into(),
            ));
        }

        tx.execute(
            "INSERT INTO master_order_items (id, order_id, item_id, entity_id, name, unit_price_cents, quantity, notes)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                format!("{}:{}", order.order_id, index),
                order.order_id,
                item.item_id,
                item.entity_id,
                item.name,
                currency_to_cents(item.unit_price)?,
                item.quantity,
                item.notes,
            ],
        )?;
    }

    for ticket in &order.sub_tickets {
        if ticket.sub_ticket_id.trim().is_empty()
            || ticket.parent_order_id != order.order_id
            || ticket.entity_id.trim().is_empty()
            || ticket.items.is_empty()
        {
            return Err(CoreError::General(
                "sub-ticket has invalid required fields".into(),
            ));
        }

        tx.execute(
            "INSERT INTO subtickets (sub_ticket_id, parent_order_id, entity_id, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                ticket.sub_ticket_id,
                ticket.parent_order_id,
                ticket.entity_id,
                ticket.status,
                ticket.created_at,
                ticket.created_at,
            ],
        )?;

        for (index, item) in ticket.items.iter().enumerate() {
            if item.item_id.trim().is_empty()
                || item.entity_id.trim().is_empty()
                || item.quantity <= 0
            {
                return Err(CoreError::General(
                    "sub-ticket item has invalid required fields".into(),
                ));
            }
            tx.execute(
                "INSERT INTO subticket_items (id, sub_ticket_id, item_id, entity_id, name, unit_price_cents, quantity, notes)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    format!("{}:{}", ticket.sub_ticket_id, index),
                    ticket.sub_ticket_id,
                    item.item_id,
                    item.entity_id,
                    item.name,
                    currency_to_cents(item.unit_price)?,
                    item.quantity,
                    item.notes,
                ],
            )?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Load persisted master orders in the JSON shape consumed by the Go API.
pub fn list_master_orders(db: &Db) -> Result<Vec<MasterOrderRecord>, CoreError> {
    let conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let mut orders_stmt = conn.prepare(
        "SELECT order_id, source, table_id, subtotal_cents, tax_cents, total_cents, status, created_at
         FROM master_orders ORDER BY created_at DESC, order_id DESC",
    )?;
    let order_rows = orders_stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, Option<String>>(2)?,
            row.get::<_, i64>(3)?,
            row.get::<_, i64>(4)?,
            row.get::<_, i64>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
        ))
    })?;

    let mut orders = Vec::new();
    for row in order_rows {
        let (order_id, source, table_id, subtotal, tax, total, status, created_at) = row?;
        let mut items_stmt = conn.prepare(
            "SELECT item_id, entity_id, name, unit_price_cents, quantity, notes
             FROM master_order_items WHERE order_id = ?1 ORDER BY id",
        )?;
        let items = items_stmt
            .query_map(params![order_id], |row| {
                Ok(MasterOrderItemRecord {
                    item_id: row.get(0)?,
                    entity_id: row.get(1)?,
                    name: row.get(2)?,
                    unit_price: row.get::<_, i64>(3)? as f64 / 100.0,
                    quantity: row.get(4)?,
                    notes: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut tickets_stmt = conn.prepare(
            "SELECT sub_ticket_id, parent_order_id, entity_id, status, created_at
             FROM subtickets WHERE parent_order_id = ?1 ORDER BY created_at, sub_ticket_id",
        )?;
        let ticket_rows = tickets_stmt.query_map(params![order_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })?;
        let mut sub_tickets = Vec::new();
        for ticket_row in ticket_rows {
            let (ticket_id, parent_order_id, entity_id, ticket_status, ticket_created_at) =
                ticket_row?;
            let mut ticket_items_stmt = conn.prepare(
                "SELECT item_id, entity_id, name, unit_price_cents, quantity, notes
                 FROM subticket_items WHERE sub_ticket_id = ?1 ORDER BY id",
            )?;
            let ticket_items = ticket_items_stmt
                .query_map(params![ticket_id], |row| {
                    Ok(MasterOrderItemRecord {
                        item_id: row.get(0)?,
                        entity_id: row.get(1)?,
                        name: row.get(2)?,
                        unit_price: row.get::<_, i64>(3)? as f64 / 100.0,
                        quantity: row.get(4)?,
                        notes: row.get(5)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            sub_tickets.push(SubTicketRecord {
                sub_ticket_id: ticket_id,
                parent_order_id,
                entity_id,
                items: ticket_items,
                status: ticket_status,
                created_at: ticket_created_at,
            });
        }

        orders.push(MasterOrderRecord {
            order_id,
            source,
            table_id,
            items,
            sub_tickets,
            subtotal: subtotal as f64 / 100.0,
            tax: tax as f64 / 100.0,
            total: total as f64 / 100.0,
            status,
            created_at,
        });
    }
    Ok(orders)
}

pub fn upsert_inventory(db: &Db, item: &InventoryRecord) -> Result<(), CoreError> {
    if item.item_id.trim().is_empty()
        || item.entity_id.trim().is_empty()
        || item.name.trim().is_empty()
        || item.unit.trim().is_empty()
        || !item.quantity.is_finite()
        || item.quantity < 0.0
        || !item.low_stock_threshold.is_finite()
        || item.low_stock_threshold < 0.0
    {
        return Err(CoreError::General("invalid inventory record".into()));
    }

    let conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    conn.execute(
        "INSERT INTO inventory_stock (item_id, entity_id, name, quantity, unit, low_stock_threshold, sku, cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, unixepoch())
         ON CONFLICT(item_id) DO UPDATE SET entity_id = excluded.entity_id, name = excluded.name,
         quantity = excluded.quantity, unit = excluded.unit,
         low_stock_threshold = excluded.low_stock_threshold, sku = excluded.sku,
         cost_price_cents = excluded.cost_price_cents, selling_price_cents = excluded.selling_price_cents,
         image = excluded.image, is_raw_ingredient = excluded.is_raw_ingredient,
         recipe_json = excluded.recipe_json, updated_at = unixepoch()",
        params![
            item.item_id,
            item.entity_id,
            item.name,
            item.quantity,
            item.unit,
            item.low_stock_threshold,
            item.sku,
            item.cost_price_cents,
            item.selling_price_cents,
            item.image,
            item.is_raw_ingredient as i32,
            item.recipe_json,
        ],
    )?;
    Ok(())
}

pub fn list_inventory(db: &Db) -> Result<Vec<InventoryRecord>, CoreError> {
    let conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let mut stmt = conn.prepare(
        "SELECT item_id, entity_id, name, quantity, unit, low_stock_threshold, sku, cost_price_cents,
         selling_price_cents, image, is_raw_ingredient, recipe_json
         FROM inventory_stock ORDER BY name, item_id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(InventoryRecord {
            item_id: row.get(0)?,
            entity_id: row.get(1)?,
            name: row.get(2)?,
            quantity: row.get(3)?,
            unit: row.get(4)?,
            low_stock_threshold: row.get(5)?,
            sku: row.get(6)?,
            cost_price_cents: row.get(7)?,
            selling_price_cents: row.get(8)?,
            image: row.get(9)?,
            is_raw_ingredient: row.get::<_, i32>(10)? != 0,
            recipe_json: row.get(11)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub fn delete_inventory(db: &Db, item_id: &str) -> Result<(), CoreError> {
    let conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let deleted = conn.execute("DELETE FROM inventory_stock WHERE item_id = ?1", params![item_id])?;
    if deleted != 1 {
        return Err(CoreError::General("inventory item not found".into()));
    }
    Ok(())
}

pub fn deduct_inventory(db: &Db, item_id: &str, quantity: f64) -> Result<(), CoreError> {
    if item_id.trim().is_empty() || !quantity.is_finite() || quantity <= 0.0 {
        return Err(CoreError::General("invalid inventory deduction".into()));
    }
    let conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let changed = conn.execute(
        "UPDATE inventory_stock SET quantity = MAX(quantity - ?1, 0), updated_at = unixepoch()
         WHERE item_id = ?2",
        params![quantity, item_id],
    )?;
    if changed == 0 {
        return Ok(());
    }
    Ok(())
}

// ==================== Staff CRUD ====================

use crate::models::{CreateStaffPayload, StaffEmployee, UpdateStaffPayload};
use argon2::{password_hash::SaltString, PasswordHasher};

/// List all staff members with metadata.
pub fn list_staff(db: &Db) -> Result<Vec<StaffEmployee>, CoreError> {
    let conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let mut stmt = conn.prepare(
        "SELECT u.id, u.username, u.role, u.pin_hash, u.is_active,
                COALESCE(sm.full_name, u.username) AS full_name,
                COALESCE(sm.email, '') AS email,
                COALESCE(sm.phone, '') AS phone,
                COALESCE(sm.pay_type, 'Hourly') AS pay_type,
                COALESCE(sm.hourly_wage_cents, 0) AS hourly_wage_cents,
                COALESCE(sm.start_date, '') AS start_date,
                COALESCE(sm.date_of_birth, '') AS date_of_birth,
                COALESCE(sm.address, '') AS address,
                COALESCE(sm.emergency_contact, '') AS emergency_contact,
                COALESCE(sm.emergency_phone, '') AS emergency_phone,
                COALESCE(sm.avatar_url, '') AS avatar_url,
                COALESCE(sm.status, CASE WHEN u.is_active = 1 THEN 'active' ELSE 'inactive' END) AS status
         FROM users u
         LEFT JOIN staff_metadata sm ON sm.user_id = u.id
         ORDER BY full_name, u.id",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(StaffEmployee {
            id: row.get(0)?,
            name: row.get(6)?,
            role: row.get(2)?,
            pin: "".to_string(), // never expose pin_hash
            email: row.get(7)?,
            phone: row.get(8)?,
            pay_type: row.get(9)?,
            hourly_wage: row.get::<_, i64>(10)? as f64 / 100.0,
            start_date: row.get(11)?,
            date_of_birth: row.get(12)?,
            address: row.get(13)?,
            emergency_contact_name: row.get(14)?,
            emergency_contact_phone: row.get(15)?,
            avatar: row.get(16)?,
            status: row.get(17)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// Create a new staff member. Hashes the PIN and inserts into users + staff_metadata.
pub fn create_staff(db: &Db, payload: &CreateStaffPayload) -> Result<String, CoreError> {
    if payload.name.trim().is_empty() {
        return Err(CoreError::General("staff name is required".into()));
    }
    if payload.pin.trim().len() < 4 {
        return Err(CoreError::General("PIN must be at least 4 digits".into()));
    }
    let role_lower = payload.role.to_lowercase();
    let valid_roles = ["administrator", "manager", "waiter", "chef", "bartender"];
    if !valid_roles.contains(&role_lower.as_str()) {
        return Err(CoreError::General(format!("invalid role: {}", payload.role)));
    }

    let user_id = format!("u-{}", Uuid::new_v4().to_string().replace('-', "")[..12].to_string());
    let salt = SaltString::generate(&mut rand::rngs::OsRng);
    let argon2 = argon2::Argon2::default();
    let pin_hash = argon2
        .hash_password(payload.pin.as_bytes(), &salt)
        .map_err(|e| CoreError::Argon2Hash(format!("{:?}", e)))?
        .to_string();

    let mut conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let tx = conn.transaction()?;

    tx.execute(
        "INSERT INTO users (id, entity_id, username, password_hash, pin_hash, role, is_active, created_at)
         VALUES (?1, NULL, ?2, '', ?3, ?4, 1, unixepoch())",
        params![user_id, payload.name, pin_hash, role_lower],
    )?;

    tx.execute(
        "INSERT INTO staff_metadata
         (user_id, full_name, email, phone, pay_type, hourly_wage_cents, start_date, date_of_birth,
          address, emergency_contact, emergency_phone, avatar_url, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, '', 'active', unixepoch())",
        params![
            user_id,
            payload.name,
            payload.email.as_deref().unwrap_or(""),
            payload.phone.as_deref().unwrap_or(""),
            payload.pay_type.as_deref().unwrap_or("Hourly"),
            ((payload.hourly_wage.unwrap_or(0.0) * 100.0).round() as i64),
            payload.start_date.as_deref().unwrap_or(""),
            payload.date_of_birth.as_deref().unwrap_or(""),
            payload.address.as_deref().unwrap_or(""),
            payload.emergency_contact_name.as_deref().unwrap_or(""),
            payload.emergency_contact_phone.as_deref().unwrap_or(""),
        ],
    )?;

    tx.commit()?;
    Ok(user_id)
}

/// Update an existing staff member.
pub fn update_staff(db: &Db, user_id: &str, payload: &UpdateStaffPayload) -> Result<(), CoreError> {
    let mut conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let tx = conn.transaction()?;

    // Update users table fields if provided
    if let Some(ref role) = payload.role {
        let role_lower = role.to_lowercase();
        let valid_roles = ["administrator", "manager", "waiter", "chef", "bartender"];
        if !valid_roles.contains(&role_lower.as_str()) {
            return Err(CoreError::General(format!("invalid role: {}", role)));
        }
        tx.execute(
            "UPDATE users SET role = ?1 WHERE id = ?2",
            params![role_lower, user_id],
        )?;
    }
    if let Some(ref name) = payload.name {
        tx.execute(
            "UPDATE users SET username = ?1 WHERE id = ?2",
            params![name, user_id],
        )?;
    }
    if let Some(ref pin) = payload.pin {
        if pin.len() < 4 {
            return Err(CoreError::General("PIN must be at least 4 digits".into()));
        }
        let salt = SaltString::generate(&mut rand::rngs::OsRng);
        let argon2 = argon2::Argon2::default();
        let pin_hash = argon2
            .hash_password(pin.as_bytes(), &salt)
            .map_err(|e| CoreError::Argon2Hash(format!("{:?}", e)))?
            .to_string();
        tx.execute(
            "UPDATE users SET pin_hash = ?1 WHERE id = ?2",
            params![pin_hash, user_id],
        )?;
    }
    if let Some(ref status) = payload.status {
        let is_active = if status == "active" { 1 } else { 0 };
        tx.execute(
            "UPDATE users SET is_active = ?1 WHERE id = ?2",
            params![is_active, user_id],
        )?;
    }

    // Upsert staff_metadata fields
    tx.execute(
        "INSERT INTO staff_metadata (user_id, full_name, email, phone, pay_type, hourly_wage_cents,
         start_date, date_of_birth, address, emergency_contact, emergency_phone, avatar_url, status, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, '', ?12, unixepoch())
         ON CONFLICT(user_id) DO UPDATE SET
            full_name = COALESCE(excluded.full_name, staff_metadata.full_name),
            email = COALESCE(excluded.email, staff_metadata.email),
            phone = COALESCE(excluded.phone, staff_metadata.phone),
            pay_type = COALESCE(excluded.pay_type, staff_metadata.pay_type),
            hourly_wage_cents = COALESCE(excluded.hourly_wage_cents, staff_metadata.hourly_wage_cents),
            start_date = COALESCE(excluded.start_date, staff_metadata.start_date),
            date_of_birth = COALESCE(excluded.date_of_birth, staff_metadata.date_of_birth),
            address = COALESCE(excluded.address, staff_metadata.address),
            emergency_contact = COALESCE(excluded.emergency_contact, staff_metadata.emergency_contact),
            emergency_phone = COALESCE(excluded.emergency_phone, staff_metadata.emergency_phone),
            status = COALESCE(excluded.status, staff_metadata.status),
            updated_at = unixepoch()",
        params![
            user_id,
            payload.name.as_deref().unwrap_or(""),
            payload.email.as_deref().unwrap_or(""),
            payload.phone.as_deref().unwrap_or(""),
            payload.pay_type.as_deref().unwrap_or("Hourly"),
            ((payload.hourly_wage.unwrap_or(0.0) * 100.0).round() as i64),
            payload.start_date.as_deref().unwrap_or(""),
            payload.date_of_birth.as_deref().unwrap_or(""),
            payload.address.as_deref().unwrap_or(""),
            payload.emergency_contact_name.as_deref().unwrap_or(""),
            payload.emergency_contact_phone.as_deref().unwrap_or(""),
            payload.status.as_deref().unwrap_or("active"),
        ],
    )?;

    tx.commit()?;
    Ok(())
}

/// Delete a staff member (soft-delete by setting is_active = 0).
pub fn delete_staff(db: &Db, user_id: &str) -> Result<(), CoreError> {
    let conn = db
        .lock()
        .map_err(|_| CoreError::General("database lock poisoned".into()))?;
    let changed = conn.execute(
        "UPDATE users SET is_active = 0 WHERE id = ?1",
        params![user_id],
    )?;
    if changed == 0 {
        return Err(CoreError::General("staff member not found".into()));
    }
    Ok(())
}
