use epos_core::{
    crud::{deduct_inventory, list_inventory, upsert_inventory},
    db::init_db,
    models::InventoryRecord,
};
use tempfile::NamedTempFile;

#[test]
fn inventory_survives_database_reopen() {
    let database_file = NamedTempFile::new().expect("temporary database");
    let item = InventoryRecord {
        item_id: "burger_classic".into(),
        entity_id: "GRILL".into(),
        name: "Truffle Angus Burger".into(),
        quantity: 24.0,
        unit: "pcs".into(),
        low_stock_threshold: 8.0,
        sku: "GRL-001-BGR".into(),
        cost_price_cents: 580,
        selling_price_cents: 1850,
        image: "burger.jpg".into(),
        is_raw_ingredient: false,
        recipe_json: "[]".into(),
    };

    {
        let db = init_db(database_file.path(), "inventory-test-key").expect("open database");
        upsert_inventory(&db, &item).expect("save inventory");
        deduct_inventory(&db, "burger_classic", 2.0).expect("deduct inventory");
        let listed = list_inventory(&db).expect("list inventory");
        let stored = listed
            .iter()
            .find(|record| record.item_id == "burger_classic")
            .expect("stored inventory item");
        assert_eq!(stored.quantity, 22.0);
    }

    let reopened = init_db(database_file.path(), "inventory-test-key").expect("reopen database");
    let listed = list_inventory(&reopened).expect("list reopened inventory");
    let stored = listed
        .iter()
        .find(|record| record.item_id == "burger_classic")
        .expect("reopened inventory item");
    assert_eq!(stored.quantity, 22.0);
    assert_eq!(stored.low_stock_threshold, 8.0);
    assert_eq!(stored.selling_price_cents, 1850);
    assert_eq!(stored.sku, "GRL-001-BGR");
}
