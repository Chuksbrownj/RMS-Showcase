use crate::crud;
use crate::db::Db;
use crate::error::CoreError;
use crate::models::MasterOrderPayload;
use crate::rbac::{check_permission, Action, Role};
use crate::security::{
    authenticate_by_pin, sanitize_input, sign_transaction, verify_session_token,
};
use std::ffi::{CStr, CString};
use std::os::raw::c_char;
use std::panic::{catch_unwind, AssertUnwindSafe};

// ---------- C-compatible structs ----------

#[repr(C)]
pub struct FFIResult {
    pub success: bool,
    pub error_code: i32,
    pub error_message: *mut c_char, // null if success
}

#[repr(C)]
pub struct SessionResult {
    pub valid: bool,
    pub user_id: *mut c_char,
    pub role: *mut c_char,
    pub error_code: i32,
    pub error_message: *mut c_char,
}

#[repr(C)]
pub struct AuthResult {
    pub success: bool,
    pub token: *mut c_char,
    pub error_message: *mut c_char,
}

// ---------- Helper functions ----------

fn c_string_to_rust(ptr: *const c_char) -> Result<String, CoreError> {
    if ptr.is_null() {
        return Err(CoreError::InvalidUtf8);
    }
    let c_str = unsafe { CStr::from_ptr(ptr) };
    Ok(c_str.to_str()?.to_string())
}

fn rust_string_to_c(s: String) -> *mut c_char {
    CString::new(s).unwrap_or_default().into_raw()
}

fn db_from_ptr(db_ptr: *mut Db) -> Result<&'static Db, CoreError> {
    if db_ptr.is_null() {
        return Err(CoreError::Database(rusqlite::Error::InvalidQuery));
    }
    let db = unsafe { &*db_ptr };
    Ok(db)
}

// ---------- Exported FFI functions ----------

/// Sanitize a free-text input string.
/// Returns a newly allocated C string (caller must free with free_string).
#[unsafe(no_mangle)]
pub extern "C" fn sanitize_input_ffi(raw: *const c_char) -> *mut c_char {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<String, CoreError> {
        let input = c_string_to_rust(raw)?;
        Ok(sanitize_input(&input))
    }));

    match result {
        Ok(Ok(sanitized)) => rust_string_to_c(sanitized),
        _ => std::ptr::null_mut(),
    }
}

/// Verify a JWT session token.
/// Returns SessionResult struct with user_id and role on success.
#[unsafe(no_mangle)]
pub extern "C" fn verify_session_token_ffi(token: *const c_char) -> SessionResult {
    let result = catch_unwind(AssertUnwindSafe(
        || -> Result<(String, String), CoreError> {
            let token = c_string_to_rust(token)?;
            let secret = std::env::var("JWT_SECRET").unwrap_or_else(|_| "dev-secret-key".into());
            verify_session_token(&token, &secret)
        },
    ));

    match result {
        Ok(Ok((user_id, role))) => SessionResult {
            valid: true,
            user_id: rust_string_to_c(user_id),
            role: rust_string_to_c(role),
            error_code: 0,
            error_message: std::ptr::null_mut(),
        },
        Ok(Err(e)) => SessionResult {
            valid: false,
            user_id: std::ptr::null_mut(),
            role: std::ptr::null_mut(),
            error_code: 1,
            error_message: rust_string_to_c(e.to_string()),
        },
        Err(_) => SessionResult {
            valid: false,
            user_id: std::ptr::null_mut(),
            role: std::ptr::null_mut(),
            error_code: 2,
            error_message: rust_string_to_c("Panic in FFI".to_string()),
        },
    }
}

/// Authenticate a user by username and PIN via the database
#[unsafe(no_mangle)]
pub extern "C" fn authenticate_by_pin_ffi(
    db: *mut Db,
    username: *const c_char,
    pin: *const c_char,
) -> AuthResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<String, CoreError> {
        let db_handle = unsafe {
            if db.is_null() {
                return Err(CoreError::General("Null database handle".into()));
            }
            &*db
        };
        let uname = c_string_to_rust(username)?;
        let p = c_string_to_rust(pin)?;

        let conn = db_handle
            .lock()
            .map_err(|_| CoreError::General("Mutex poisoned".into()))?;
        authenticate_by_pin(&conn, &uname, &p)
    }));

    match result {
        Ok(Ok(token)) => AuthResult {
            success: true,
            token: rust_string_to_c(token),
            error_message: std::ptr::null_mut(),
        },
        Ok(Err(e)) => AuthResult {
            success: false,
            token: std::ptr::null_mut(),
            error_message: rust_string_to_c(e.to_string()),
        },
        Err(_) => AuthResult {
            success: false,
            token: std::ptr::null_mut(),
            error_message: rust_string_to_c("Panic in authenticate_by_pin_ffi".to_string()),
        },
    }
}

/// Sign a transaction payload with HMAC-SHA256.
/// Returns hex signature as C string, or null on error.
#[unsafe(no_mangle)]
pub extern "C" fn sign_transaction_ffi(payload: *const c_char) -> *mut c_char {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<String, CoreError> {
        let payload = c_string_to_rust(payload)?;
        let secret = std::env::var("HMAC_SECRET").unwrap_or_default();
        sign_transaction(&payload, &secret)
    }));

    match result {
        Ok(Ok(sig)) => rust_string_to_c(sig),
        _ => std::ptr::null_mut(),
    }
}

/// Check RBAC permission.
#[unsafe(no_mangle)]
pub extern "C" fn check_permission_ffi(role: i32, action: i32) -> bool {
    let result = catch_unwind(AssertUnwindSafe(|| {
        let role = match role {
            0 => Role::Administrator,
            1 => Role::Manager,
            2 => Role::Waiter,
            3 => Role::Chef,
            4 => Role::Bartender,
            _ => return false,
        };
        let action = match action {
            0 => Action::ViewAllOrders,
            1 => Action::Override,
            2 => Action::ManageInventory,
            3 => Action::ViewReports,
            4 => Action::OrderEntryBar,
            5 => Action::OrderEntryGrill,
            6 => Action::OrderEntryRestaurant,
            7 => Action::ViewOwnTables,
            8 => Action::ViewEntityOrders,
            9 => Action::FulfillOrder,
            10 => Action::ManageRbac,
            11 => Action::SystemConfig,
            _ => return false,
        };
        check_permission(role, action)
    }));

    result.unwrap_or(false)
}

/// Free a C string allocated by this library.
#[unsafe(no_mangle)]
pub extern "C" fn free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        unsafe { drop(CString::from_raw(ptr)) };
    }
}

/// Create a new order with items. Input is a JSON string containing "order" and "items".
/// Example: {"order": {...}, "items": [{...}, ...]}
/// Returns FFIResult with success=true on success.
#[unsafe(no_mangle)]
pub extern "C" fn create_order_ffi(
    db_ptr: *mut Db, // pointer to the Db (Arc<Mutex<Connection>>)
    json_input: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let input = c_string_to_rust(json_input)?;
        let payload: MasterOrderPayload = serde_json::from_str(&input)?;
        let db = db_from_ptr(db_ptr)?;
        crud::insert_master_order(db, &payload.order)?;
        Ok(())
    }));

    match result {
        Ok(Ok(())) => FFIResult {
            success: true,
            error_code: 0,
            error_message: std::ptr::null_mut(),
        },
        Ok(Err(e)) => FFIResult {
            success: false,
            error_code: 1,
            error_message: rust_string_to_c(e.to_string()),
        },
        Err(_) => FFIResult {
            success: false,
            error_code: 2,
            error_message: rust_string_to_c("Panic in FFI".to_string()),
        },
    }
}

/// List persisted master orders as a JSON array.
#[unsafe(no_mangle)]
pub extern "C" fn list_orders_ffi(db_ptr: *mut Db) -> *mut c_char {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<String, CoreError> {
        let db = db_from_ptr(db_ptr)?;
        Ok(serde_json::to_string(&crud::list_master_orders(db)?)?)
    }));

    match result {
        Ok(Ok(orders)) => rust_string_to_c(orders),
        _ => std::ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn list_inventory_ffi(db_ptr: *mut Db) -> *mut c_char {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<String, CoreError> {
        let db = db_from_ptr(db_ptr)?;
        Ok(serde_json::to_string(&crud::list_inventory(db)?)?)
    }));

    match result {
        Ok(Ok(items)) => rust_string_to_c(items),
        _ => std::ptr::null_mut(),
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn upsert_inventory_ffi(
    db_ptr: *mut Db,
    json_input: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let input = c_string_to_rust(json_input)?;
        let item: crate::models::InventoryRecord = serde_json::from_str(&input)?;
        let db = db_from_ptr(db_ptr)?;
        crud::upsert_inventory(db, &item)
    }));

    match result {
        Ok(Ok(())) => FFIResult { success: true, error_code: 0, error_message: std::ptr::null_mut() },
        Ok(Err(e)) => FFIResult { success: false, error_code: 1, error_message: rust_string_to_c(e.to_string()) },
        Err(_) => FFIResult { success: false, error_code: 2, error_message: rust_string_to_c("Panic in FFI".to_string()) },
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn delete_inventory_ffi(
    db_ptr: *mut Db,
    item_id: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let item_id = c_string_to_rust(item_id)?;
        let db = db_from_ptr(db_ptr)?;
        crud::delete_inventory(db, &item_id)
    }));

    match result {
        Ok(Ok(())) => FFIResult { success: true, error_code: 0, error_message: std::ptr::null_mut() },
        Ok(Err(e)) => FFIResult { success: false, error_code: 1, error_message: rust_string_to_c(e.to_string()) },
        Err(_) => FFIResult { success: false, error_code: 2, error_message: rust_string_to_c("Panic in FFI".to_string()) },
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn deduct_inventory_ffi(
    db_ptr: *mut Db,
    json_input: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let input = c_string_to_rust(json_input)?;
        let payload: serde_json::Value = serde_json::from_str(&input)?;
        let item_id = payload
            .get("item_id")
            .and_then(|value| value.as_str())
            .ok_or_else(|| CoreError::General("missing inventory item ID".into()))?;
        let quantity = payload
            .get("quantity")
            .and_then(|value| value.as_f64())
            .ok_or_else(|| CoreError::General("missing inventory quantity".into()))?;
        let db = db_from_ptr(db_ptr)?;
        crud::deduct_inventory(db, item_id, quantity)
    }));

    match result {
        Ok(Ok(())) => FFIResult { success: true, error_code: 0, error_message: std::ptr::null_mut() },
        Ok(Err(e)) => FFIResult { success: false, error_code: 1, error_message: rust_string_to_c(e.to_string()) },
        Err(_) => FFIResult { success: false, error_code: 2, error_message: rust_string_to_c("Panic in FFI".to_string()) },
    }
}

/// Update a sub-ticket status.
#[unsafe(no_mangle)]
pub extern "C" fn update_subticket_status_ffi(
    db_ptr: *mut Db,
    order_id: *const c_char,
    sub_ticket_id: *const c_char,
    new_status: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let order_id = c_string_to_rust(order_id)?;
        let sub_ticket_id = c_string_to_rust(sub_ticket_id)?;
        let new_status = c_string_to_rust(new_status)?;
        let db = db_from_ptr(db_ptr)?;
        crud::update_subticket_status(db, &order_id, &sub_ticket_id, &new_status)?;
        Ok(())
    }));

    match result {
        Ok(Ok(())) => FFIResult {
            success: true,
            error_code: 0,
            error_message: std::ptr::null_mut(),
        },
        Ok(Err(e)) => FFIResult {
            success: false,
            error_code: 1,
            error_message: rust_string_to_c(e.to_string()),
        },
        Err(_) => FFIResult {
            success: false,
            error_code: 2,
            error_message: rust_string_to_c("Panic in FFI".to_string()),
        },
    }
}

/// Start the background sync worker. Pass the database pointer and Cloudflare credentials.
/// The worker runs in a separate Tokio task.
#[unsafe(no_mangle)]
pub extern "C" fn start_sync_worker_ffi(
    db_ptr: *mut Db,
    sync_url: *const c_char,
    sync_token: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let url = c_string_to_rust(sync_url)?;
        let key = c_string_to_rust(sync_token)?;
        let db = db_from_ptr(db_ptr)?;
        let db_clone = db.clone();
        crate::sync::spawn_sync_worker(db_clone, url, key);
        Ok(())
    }));

    match result {
        Ok(Ok(())) => FFIResult {
            success: true,
            error_code: 0,
            error_message: std::ptr::null_mut(),
        },
        Ok(Err(e)) => FFIResult {
            success: false,
            error_code: 1,
            error_message: rust_string_to_c(e.to_string()),
        },
        Err(_) => FFIResult {
            success: false,
            error_code: 2,
            error_message: rust_string_to_c("Panic in FFI".to_string()),
        },
    }
}
/// Open (or create) an encrypted SQLite database and return a handle.
/// Returns null on error.
#[unsafe(no_mangle)]
pub extern "C" fn open_database_ffi(path: *const c_char, passphrase: *const c_char) -> *mut Db {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<Db, CoreError> {
        let path_str = c_string_to_rust(path)?;
        let pass_str = c_string_to_rust(passphrase)?;
        crate::db::init_db(std::path::Path::new(&path_str), &pass_str)
    }));

    match result {
        Ok(Ok(db)) => Box::into_raw(Box::new(db)),
        _ => std::ptr::null_mut(),
    }
}

/// Release the heap allocation created by open_database_ffi.
#[unsafe(no_mangle)]
pub extern "C" fn close_database_ffi(db_ptr: *mut Db) {
    if !db_ptr.is_null() {
        unsafe { drop(Box::from_raw(db_ptr)) };
    }
}

// ==================== Staff FFI ====================

/// List all staff members as a JSON array.
#[unsafe(no_mangle)]
pub extern "C" fn list_staff_ffi(db_ptr: *mut Db) -> *mut c_char {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<String, CoreError> {
        let db = db_from_ptr(db_ptr)?;
        Ok(serde_json::to_string(&crud::list_staff(db)?)?)
    }));
    match result {
        Ok(Ok(json)) => rust_string_to_c(json),
        _ => std::ptr::null_mut(),
    }
}

/// Create a new staff member. Input is JSON matching CreateStaffPayload.
/// Returns FFIResult with success=true and the new user ID as the token field.
#[unsafe(no_mangle)]
pub extern "C" fn create_staff_ffi(
    db_ptr: *mut Db,
    json_input: *const c_char,
) -> AuthResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<String, CoreError> {
        let input = c_string_to_rust(json_input)?;
        let payload: crate::models::CreateStaffPayload = serde_json::from_str(&input)?;
        let db = db_from_ptr(db_ptr)?;
        crud::create_staff(db, &payload)
    }));
    match result {
        Ok(Ok(user_id)) => AuthResult {
            success: true,
            token: rust_string_to_c(user_id),
            error_message: std::ptr::null_mut(),
        },
        Ok(Err(e)) => AuthResult {
            success: false,
            token: std::ptr::null_mut(),
            error_message: rust_string_to_c(e.to_string()),
        },
        Err(_) => AuthResult {
            success: false,
            token: std::ptr::null_mut(),
            error_message: rust_string_to_c("Panic in FFI".to_string()),
        },
    }
}

/// Update an existing staff member. Input is JSON with user_id + UpdateStaffPayload fields.
#[unsafe(no_mangle)]
pub extern "C" fn update_staff_ffi(
    db_ptr: *mut Db,
    json_input: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let input = c_string_to_rust(json_input)?;
        let parsed: serde_json::Value = serde_json::from_str(&input)?;
        let user_id = parsed
            .get("user_id")
            .and_then(|v| v.as_str())
            .ok_or_else(|| CoreError::General("missing user_id".into()))?;
        let payload: crate::models::UpdateStaffPayload =
            serde_json::from_value(parsed.get("payload")
                .cloned()
                .unwrap_or(serde_json::Value::Object(serde_json::Map::new())))?;
        let db = db_from_ptr(db_ptr)?;
        crud::update_staff(db, user_id, &payload)
    }));
    match result {
        Ok(Ok(())) => FFIResult { success: true, error_code: 0, error_message: std::ptr::null_mut() },
        Ok(Err(e)) => FFIResult { success: false, error_code: 1, error_message: rust_string_to_c(e.to_string()) },
        Err(_) => FFIResult { success: false, error_code: 2, error_message: rust_string_to_c("Panic in FFI".to_string()) },
    }
}

/// Soft-delete a staff member (sets is_active = 0).
#[unsafe(no_mangle)]
pub extern "C" fn delete_staff_ffi(
    db_ptr: *mut Db,
    user_id: *const c_char,
) -> FFIResult {
    let result = catch_unwind(AssertUnwindSafe(|| -> Result<(), CoreError> {
        let uid = c_string_to_rust(user_id)?;
        let db = db_from_ptr(db_ptr)?;
        crud::delete_staff(db, &uid)
    }));
    match result {
        Ok(Ok(())) => FFIResult { success: true, error_code: 0, error_message: std::ptr::null_mut() },
        Ok(Err(e)) => FFIResult { success: false, error_code: 1, error_message: rust_string_to_c(e.to_string()) },
        Err(_) => FFIResult { success: false, error_code: 2, error_message: rust_string_to_c("Panic in FFI".to_string()) },
    }
}
