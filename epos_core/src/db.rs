use crate::error::CoreError;
use rusqlite::{Connection, OpenFlags};
use std::path::Path;
use std::sync::{Arc, Mutex};

pub type Db = Arc<Mutex<Connection>>;

pub fn open_encrypted_db(path: &Path, passphrase: &str) -> Result<Connection, CoreError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_URI,
    )?;
    let quote = char::from(39);
    let escaped_passphrase = passphrase.replace(quote, &format!("{0}{0}", quote));
    conn.execute_batch(&format!(
        "PRAGMA key = {0}{1}{0}; ",
        quote, escaped_passphrase
    ))?;
    conn.execute_batch("SELECT count(*) FROM sqlite_master;")?;
    conn.execute_batch("PRAGMA foreign_keys = ON;")?;
    Ok(conn)
}

pub fn init_db(path: &Path, passphrase: &str) -> Result<Db, CoreError> {
    let conn = open_encrypted_db(path, passphrase)?;
    run_migrations(&conn)?;
    Ok(Arc::new(Mutex::new(conn)))
}

fn run_migrations(conn: &Connection) -> Result<(), CoreError> {
    conn.execute_batch(include_str!("../migrations/0001_initial.sql"))?;
    conn.execute_batch(include_str!("../migrations/0002_master_orders.sql"))?;
    conn.execute_batch(include_str!("../migrations/0003_subtickets.sql"))?;
    conn.execute_batch(include_str!("../migrations/0004_inventory.sql"))?;
    let has_inventory_details: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('inventory_stock') WHERE name = 'sku')",
        [],
        |row| row.get(0),
    )?;
    if !has_inventory_details {
        conn.execute_batch(include_str!("../migrations/0005_inventory_details.sql"))?;
    }
    conn.execute_batch(include_str!("../migrations/0006_inventory_seed.sql"))?;
    conn.execute_batch(include_str!("../migrations/0007_staff.sql"))?;
    Ok(())
}
