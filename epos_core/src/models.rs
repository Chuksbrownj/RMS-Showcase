use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
pub struct Entity {
    pub id: String,
    pub name: String,
    pub entity_type: String, // 'bar', 'grill', 'restaurant'
    pub created_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct User {
    pub id: String,
    pub entity_id: String,
    pub username: String,
    pub password_hash: String,
    pub pin_hash: String,
    pub role: String,
    pub is_active: bool,
    pub created_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Item {
    pub id: String,
    pub entity_id: String,
    pub name: String,
    pub price_cents: i64,
    pub category: Option<String>,
    pub is_available: bool,
    pub created_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Order {
    pub id: String,
    pub entity_id: String,
    pub table_number: Option<i64>,
    pub status: String, // 'open', 'sent', 'preparing', 'ready', 'closed', 'voided'
    pub total_cents: i64,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct OrderItem {
    pub id: String,
    pub order_id: String,
    pub item_id: String,
    pub quantity: i64,
    pub unit_price_cents: i64,
    pub notes: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SyncQueueEntry {
    pub id: String,
    pub table_name: String,
    pub operation: String, // 'INSERT', 'UPDATE'
    pub payload: String,   // JSON
    pub synced: bool,
    pub retry_count: i32,
    pub created_at: i64,
}

/// JSON payload received from the Go order service through the FFI boundary.
#[derive(Debug, Deserialize)]
pub struct MasterOrderPayload {
    pub order: MasterOrderRecord,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MasterOrderRecord {
    pub order_id: String,
    pub source: String,
    pub table_id: Option<String>,
    pub items: Vec<MasterOrderItemRecord>,
    #[serde(default)]
    pub sub_tickets: Vec<SubTicketRecord>,
    pub subtotal: f64,
    pub tax: f64,
    pub total: f64,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MasterOrderItemRecord {
    pub item_id: String,
    pub entity_id: String,
    pub name: String,
    pub unit_price: f64,
    pub quantity: i64,
    pub notes: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct SubTicketRecord {
    pub sub_ticket_id: String,
    pub parent_order_id: String,
    pub entity_id: String,
    pub items: Vec<MasterOrderItemRecord>,
    pub status: String,
    pub created_at: String,
}
