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