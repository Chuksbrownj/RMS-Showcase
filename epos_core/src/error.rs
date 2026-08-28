use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),

    #[error("invalid UTF-8 in input")]
    InvalidUtf8,

    #[error("argon2 error: {0}")]
    Argon2(String),

    #[error("argon2 password hash error: {0}")]
    Argon2Hash(String),

    #[error("UTF-8 conversion error: {0}")]
    Utf8(#[from] std::str::Utf8Error),

    #[error("JWT error: {0}")]
    Jwt(#[from] jsonwebtoken::errors::Error),

    #[error("HMAC error")]
    Hmac,

    #[error("security error: {0}")]
    Security(String),

    #[error("general error: {0}")]
    General(String),

    #[error("sync error: {0}")]
    Sync(String),

    #[error("invalid role or action")]
    InvalidRoleAction,

    #[error("permission denied")]
    PermissionDenied,

    #[error("panic caught at FFI boundary")]
    Panic,

    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("HTTP error: {0}")]
    Http(#[from] reqwest::Error),
}

// Manual From impls because argon2 errors do not implement std::error::Error
impl From<argon2::Error> for CoreError {
    fn from(err: argon2::Error) -> Self {
        CoreError::Argon2(format!("{:?}", err))
    }
}

impl From<argon2::password_hash::Error> for CoreError {
    fn from(err: argon2::password_hash::Error) -> Self {
        CoreError::Argon2Hash(format!("{:?}", err))
    }
}
