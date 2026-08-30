use epos_core::{
    crud::{insert_master_order, list_master_orders},
    db::init_db,
    models::{MasterOrderItemRecord, MasterOrderRecord, SubTicketRecord},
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
        sub_tickets: vec![SubTicketRecord {
            sub_ticket_id: "ticket-001".into(),
            parent_order_id: "order-001".into(),
            entity_id: "GRILL".into(),
            items: vec![MasterOrderItemRecord {
                item_id: "burger_classic".into(),
                entity_id: "GRILL".into(),
                name: "Classic Burger".into(),
                unit_price: 18.50,
                quantity: 2,
                notes: Some("No onion".into()),
            }],
            status: "PENDING".into(),
            created_at: "2026-08-28T12:00:00Z".into(),
        }],
        items: vec![MasterOrderItemRecord {
            item_id: "burger_classic".into(),
            entity_id: "GRILL".into(),
            name: "Classic Burger".into(),
            unit_price: 18.50,
            quantity: 2,
            notes: Some("No onion".into()),
        }, MasterOrderItemRecord {
            item_id: "fries".into(),
            entity_id: "GRILL".into(),
            name: "Fries".into(),
            unit_price: 5.00,
            quantity: 1,
            notes: None,
        }],
        subtotal: 37.00,
        tax: 3.70,
        total: 40.70,
        status: "PENDING".into(),
        created_at: "2026-08-28T12:00:00Z".into(),
    };

    insert_master_order(&db, &order).expect("order persistence");
    {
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
        assert_eq!(item_count, 2);
        let ticket_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM subtickets WHERE parent_order_id = ?1",
                params!["order-001"],
                |row| row.get(0),
            )
            .expect("stored sub-ticket");
        assert_eq!(ticket_count, 1);
        let ticket_item_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM subticket_items WHERE sub_ticket_id = ?1",
                params!["ticket-001"],
                |row| row.get(0),
            )
            .expect("stored sub-ticket item");
        assert_eq!(ticket_item_count, 1);
    }

    let listed = list_master_orders(&db).expect("list master orders");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].order_id, "order-001");
    assert_eq!(listed[0].items.len(), 2);
    assert_eq!(listed[0].sub_tickets.len(), 1);
    assert_eq!(listed[0].sub_tickets[0].items.len(), 1);
}
