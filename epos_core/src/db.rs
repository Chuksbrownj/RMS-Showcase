use rusqlite::{Connection, OpenFlags};
use std::path::Path;
use std::sync::{Arc, Mutex};
use crate::error::CoreError;

pub type Db = Arc<Mutex<Connection>>;

pub fn open_encrypted_db(path: &Path, passphrase: &str) -> Result<Connection, CoreError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE 
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_URI,
    )?;

    conn.execute_batch(&format!("PRAGMA key = '{}'; ", passphrase))?;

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
    Ok(())
}