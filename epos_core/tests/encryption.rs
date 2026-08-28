use epos_core::db::open_encrypted_db;
use rusqlite::Connection;
use tempfile::NamedTempFile;

#[test]
fn test_encryption_at_rest() {
    let tmp = NamedTempFile::new().unwrap();
    let path = tmp.path().to_str().unwrap();

    // Create encrypted database
    let conn = open_encrypted_db(std::path::Path::new(path), "testkey123").unwrap();
    conn.execute("CREATE TABLE test (id INTEGER PRIMARY KEY, data TEXT)", [])
        .unwrap();
    conn.execute("INSERT INTO test (data) VALUES ('secret')", [])
        .unwrap();
    drop(conn);

    // Try to open without key, should fail
    let result = Connection::open(path);
    assert!(result.is_ok()); // It can open, but reading will fail if SQLCipher is used
    let conn2 = result.unwrap();
    let err = conn2.execute("SELECT * FROM test", []).unwrap_err();
    assert!(
        err.to_string().contains("file is not a database") || err.to_string().contains("malformed")
    );
}
