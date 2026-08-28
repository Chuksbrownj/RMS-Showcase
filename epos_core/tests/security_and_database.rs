use epos_core::{
    db::init_db,
    security::{
        authenticate_by_pin, hash_secret, sanitize_input, sign_transaction, verify_session_token,
    },
};
use rusqlite::params;
use tempfile::NamedTempFile;

#[test]
fn encrypted_database_authenticates_users_and_issues_valid_sessions() {
    std::env::set_var("JWT_SECRET", "security-and-database-test-secret");

    let database_file = NamedTempFile::new().expect("temporary database");
    let db = init_db(database_file.path(), "database-test-passphrase").expect("encrypted database");
    let pin_hash = hash_secret("2468").expect("PIN hash");

    {
        let conn = db.lock().expect("database lock");
        conn.execute(
            "INSERT INTO entities (id, name, type) VALUES (?1, ?2, ?3)",
            params!["test-entity", "Test Entity", "restaurant"],
        )
        .expect("entity insert");
        conn.execute(
            "INSERT INTO users (id, entity_id, username, password_hash, pin_hash, role, is_active)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1)",
            params![
                "test-user",
                "test-entity",
                "Security Tester",
                "",
                pin_hash,
                "waiter"
            ],
        )
        .expect("user insert");
    }

    let conn = db.lock().expect("database lock");
    let token = authenticate_by_pin(&conn, "Security Tester", "2468").expect("valid PIN");
    let (user_id, role) = verify_session_token(&token, "security-and-database-test-secret")
        .expect("valid session token");
    assert_eq!(user_id, "test-user");
    assert_eq!(role, "waiter");
    assert!(authenticate_by_pin(&conn, "Security Tester", "0000").is_err());

    assert_eq!(sanitize_input("<script>\u{0000}"), "&lt;script&gt; ");
    let signature = sign_transaction("order-123", "hmac-test-secret").expect("HMAC signature");
    assert_eq!(signature.len(), 64);
}
