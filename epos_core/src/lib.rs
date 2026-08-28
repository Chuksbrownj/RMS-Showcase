pub mod crud;
pub mod db;
pub mod error;
pub mod ffi;
pub mod models;
pub mod rbac;
pub mod security;
pub mod sync;

use std::sync::Once;

static INIT: Once = Once::new();

#[unsafe(no_mangle)]
pub extern "C" fn init_core() {
    INIT.call_once(|| {
        env_logger::init();
    });
}
