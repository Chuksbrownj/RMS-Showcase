pub mod error;
pub mod db;
pub mod rbac;
pub mod security;
pub mod ffi;
pub mod sync;
pub mod crud;
pub mod models;

use std::sync::Once;

static INIT: Once = Once::new();

#[unsafe(no_mangle)]
pub extern "C" fn init_core() {
    INIT.call_once(|| {
        env_logger::init();
    });
}