use crate::error::CoreError;
use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use rand::rngs::OsRng;
use ring::hmac;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

/// Sanitize free-text input to prevent HTML/JS injection and remove control characters.
pub fn sanitize_input(raw: &str) -> String {
    raw.chars()
        .map(|c| match c {
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '&' => "&amp;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&#x27;".to_string(),
            c if c.is_control() => " ".to_string(),
            c => c.to_string(),
        })
        .collect()
}

/// Hash a password or PIN using Argon2id.
pub fn hash_secret(secret: &str) -> Result<String, CoreError> {
    let salt = SaltString::generate(&mut OsRng);
    let argon2 = Argon2::default();
    let hash = argon2.hash_password(secret.as_bytes(), &salt)?.to_string();
    Ok(hash)
}

/// Verify a secret against an Argon2 hash.
pub fn verify_secret(secret: &str, hash: &str) -> Result<bool, CoreError> {
    let parsed_hash = PasswordHash::new(hash)?;
    Ok(Argon2::default()
        .verify_password(secret.as_bytes(), &parsed_hash)
        .is_ok())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String,  // user id
    pub role: String, // role as string
    pub exp: usize,   // expiration timestamp (seconds since epoch)
}

/// Generate a JWT for a user session.
pub fn generate_session_token(
    user_id: &str,
    role: &str,
    secret: &str,
    ttl_seconds: usize,
) -> Result<String, CoreError> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("Time went backwards")
        .as_secs() as usize;
    let expiration = now + ttl_seconds;
    let claims = Claims {
        sub: user_id.to_string(),
        role: role.to_string(),
        exp: expiration,
    };
    Ok(encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )?)
}

/// Verify a JWT and return user ID and role.
pub fn verify_session_token(token: &str, secret: &str) -> Result<(String, String), CoreError> {
    let validation = Validation::default();
    let token_data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )?;
    Ok((token_data.claims.sub, token_data.claims.role))
}

/// Sign a transaction payload with HMAC-SHA256, returning hex signature.
pub fn sign_transaction(payload: &str, hmac_secret: &str) -> Result<String, CoreError> {
    let key = hmac::Key::new(hmac::HMAC_SHA256, hmac_secret.as_bytes());
    let signature = hmac::sign(&key, payload.as_bytes());
    Ok(hex::encode(signature.as_ref()))
}

/// Authenticate a user by username and PIN, returning a JWT token on success.
pub fn authenticate_by_pin(
    conn: &Connection,
    username: &str,
    pin: &str,
) -> Result<String, CoreError> {
    let mut stmt =
        conn.prepare("SELECT u.id, u.role, u.pin_hash FROM users u LEFT JOIN staff_metadata sm ON sm.user_id = u.id WHERE (u.username = ?1 OR sm.full_name = ?1 OR u.id = ?1) AND u.is_active = 1")?;
    let mut rows = stmt.query([username])?;

    let row = rows
        .next()?
        .ok_or_else(|| CoreError::Security("User not found or inactive".into()))?;

    let id: String = row.get(0)?;
    let role: String = row.get(1)?;
    let pin_hash: String = row.get(2)?;

    if !verify_secret(pin, &pin_hash)? {
        return Err(CoreError::Security("Invalid PIN".into()));
    }

    let secret = std::env::var("JWT_SECRET").unwrap_or_else(|_| "dev-secret-key".into());
    let ttl_seconds = 8 * 3600; // 8 hour shift

    generate_session_token(&id, &role, &secret, ttl_seconds)
}
