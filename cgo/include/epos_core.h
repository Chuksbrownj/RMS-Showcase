#ifndef RUST_CORE_H
#define RUST_CORE_H

#include <stdint.h>
#include <stdbool.h>

// Opaque pointer to the database handle (Arc<Mutex<Connection>>)
typedef struct DbHandle DbHandle;

// Result structs
typedef struct {
    bool success;
    int32_t error_code;
    char* error_message;
} FFIResult;

typedef struct {
    bool valid;
    char* user_id;
    char* role;
    int32_t error_code;
    char* error_message;
} SessionResult;

typedef struct {
    bool success;
    char* token;
    char* error_message;
} AuthResult;

// Role and Action enums (int values)
typedef enum {
    Role_Administrator = 0,
    Role_Manager = 1,
    Role_Waiter = 2,
    Role_Chef = 3,
    Role_Bartender = 4,
} Role;

typedef enum {
    Action_ViewAllOrders = 0,
    Action_Override = 1,
    Action_ManageInventory = 2,
    Action_ViewReports = 3,
    Action_OrderEntryBar = 4,
    Action_OrderEntryGrill = 5,
    Action_OrderEntryRestaurant = 6,
    Action_ViewOwnTables = 7,
    Action_ViewEntityOrders = 8,
    Action_FulfillOrder = 9,
    Action_ManageRbac = 10,
    Action_SystemConfig = 11,
} Action;

// Functions
void init_core(void);
char* sanitize_input_ffi(const char* raw);
SessionResult verify_session_token_ffi(const char* token);
AuthResult authenticate_by_pin_ffi(DbHandle* db, const char* username, const char* pin);
char* sign_transaction_ffi(const char* payload);
bool check_permission_ffi(int32_t role, int32_t action);
DbHandle* open_database_ffi(const char* path, const char* passphrase);
void close_database_ffi(DbHandle* db);
FFIResult create_order_ffi(DbHandle* db, const char* json_input);
char* list_orders_ffi(DbHandle* db);
char* list_inventory_ffi(DbHandle* db);
FFIResult upsert_inventory_ffi(DbHandle* db, const char* json_input);
FFIResult delete_inventory_ffi(DbHandle* db, const char* item_id);
FFIResult deduct_inventory_ffi(DbHandle* db, const char* json_input);
FFIResult update_subticket_status_ffi(DbHandle* db, const char* order_id, const char* sub_ticket_id, const char* new_status);
FFIResult start_sync_worker_ffi(DbHandle* db, const char* sync_url, const char* sync_token);

// Staff CRUD
char* list_staff_ffi(DbHandle* db);
AuthResult create_staff_ffi(DbHandle* db, const char* json_input);
FFIResult update_staff_ffi(DbHandle* db, const char* json_input);
FFIResult delete_staff_ffi(DbHandle* db, const char* user_id);

void free_string(char* ptr);

#endif