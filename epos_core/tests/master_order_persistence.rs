use epos_core::{
    crud::insert_master_order,
    db::init_db,
    models::{MasterOrderItemRecord, MasterOrderRecord},
};
use rusqlite::params;
use tempfile::NamedTempFile;

#[test]
fn stores_go_master_order_payload_atomically() {
    let database_file = NamedTempFile::new().expect("temporary database");
    let db =
        init_db(database_file.path(), "order-persistence-test-key").expect("encrypted database");
    let order = MasterOrderRecord {
        order_id: "order-001".into(),
        source: "ON_SITE_POS".into(),
        table_id: Some("T-12".into()),
        sub_tickets: vec![],
        items: vec![MasterOrderItemRecord {
            item_id: "burger_classic".into(),
            entity_id: "GRILL".into(),
            name: "Classic Burger".into(),
            unit_price: 18.50,
            quantity: 2,
            notes: Some("No onion".into()),
        }],
        subtotal: 37.00,
        tax: 3.70,
        total: 40.70,
        status: "PENDING".into(),
        created_at: "2026-08-28T12:00:00Z".into(),
    };

    insert_master_order(&db, &order).expect("order persistence");
    let conn = db.lock().expect("database lock");
    let stored: (String, i64, i64, i64) = conn
        .query_row(
            "SELECT source, subtotal_cents, tax_cents, total_cents FROM master_orders WHERE order_id = ?1",
            params!["order-001"],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .expect("stored master order");
    assert_eq!(stored, ("ON_SITE_POS".into(), 3700, 370, 4070));
    let item_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM master_order_items WHERE order_id = ?1",
            params!["order-001"],
            |row| row.get(0),
        )
        .expect("stored order item");
    assert_eq!(item_count, 1);
}
