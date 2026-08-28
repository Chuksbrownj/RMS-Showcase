use crate::db::Db;
use crate::error::CoreError;
use crate::models::{MasterOrderRecord, Order, OrderItem, User};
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
pub fn update_order_status(db: &Db, order_id: &str, new_status: &str) -> Result<(), CoreError> {
    let mut conn = db.lock().unwrap();
    let tx = conn.transaction()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;

    tx.execute(
        "UPDATE orders SET status = ?1, updated_at = ?2 WHERE id = ?3",
        params![new_status, now, order_id],
    )?;

    let payload = json!({
        "id": order_id,
        "status": new_status,
        "updated_at": now,
    })
    .to_string();
    enqueue_sync(&tx, "orders", "UPDATE", &payload)?;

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
    tx.commit()?;
    Ok(())
}
