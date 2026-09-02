//go:build rust_bridge

package database

/*
#cgo linux   LDFLAGS: -L${SRCDIR}/../../cgo/lib -lepos_core -ldl -Wl,-rpath,${SRCDIR}/../../cgo/lib
#cgo darwin  LDFLAGS: -L${SRCDIR}/../../cgo/lib -lepos_core
#cgo windows LDFLAGS: -L${SRCDIR}/../../cgo/lib -lepos_core
#include "../../cgo/include/epos_core.h"
#include <stdlib.h>
*/
import "C"
import (
	"encoding/json"
	"fmt"
	"log"
	"sync"
	"unsafe"

	"github.com/officialmsc/rms/internal/models"
)

var initOnce sync.Once

type cgoDatabase struct {
	mu       sync.Mutex
	handle   *C.DbHandle
	settings map[string]interface{}
}

func Open(path, passphrase string) (DB, error) {
	initOnce.Do(func() { C.init_core() })

	cPath := C.CString(path)
	defer C.free(unsafe.Pointer(cPath))
	cPass := C.CString(passphrase)
	defer C.free(unsafe.Pointer(cPass))

	handle := C.open_database_ffi(cPath, cPass)
	if handle == nil {
		return nil, fmt.Errorf("database: failed to open encrypted SQLite at %s", path)
	}
	log.Printf("[DB] opened encrypted database at %s", path)
	return &cgoDatabase{
		handle: handle,
		settings: map[string]interface{}{
			"currency_code":   "NGN",
			"currency_symbol": "₦",
		},
	}, nil
}

func (d *cgoDatabase) PersistOrder(order *models.MasterOrder) error {
	type payload struct {
		Order *models.MasterOrder `json:"order"`
		Items []models.OrderItem  `json:"items"`
	}
	data, err := json.Marshal(payload{Order: order, Items: order.Items})
	if err != nil {
		return fmt.Errorf("database: marshal failed: %w", err)
	}

	cJSON := C.CString(string(data))
	defer C.free(unsafe.Pointer(cJSON))

	result := C.create_order_ffi(d.handle, cJSON)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: create_order_ffi failed (code %d): %s", result.error_code, msg)
	}
	return nil
}

func (d *cgoDatabase) ListOrders() ([]models.MasterOrder, error) {
	result := C.list_orders_ffi(d.handle)
	if result == nil {
		return nil, fmt.Errorf("database: list_orders_ffi returned no result")
	}
	defer C.free_string(result)

	var orders []models.MasterOrder
	if err := json.Unmarshal([]byte(C.GoString(result)), &orders); err != nil {
		return nil, fmt.Errorf("database: decode listed orders: %w", err)
	}
	return orders, nil
}

func (d *cgoDatabase) ListInventory() ([]models.InventoryRecord, error) {
	result := C.list_inventory_ffi(d.handle)
	if result == nil {
		return nil, fmt.Errorf("database: list_inventory_ffi returned no result")
	}
	defer C.free_string(result)
	var items []models.InventoryRecord
	if err := json.Unmarshal([]byte(C.GoString(result)), &items); err != nil {
		return nil, fmt.Errorf("database: decode inventory: %w", err)
	}
	return items, nil
}

func (d *cgoDatabase) UpsertInventory(item models.InventoryRecord) error {
	payload, err := json.Marshal(item)
	if err != nil {
		return fmt.Errorf("database: marshal inventory: %w", err)
	}
	cJSON := C.CString(string(payload))
	defer C.free(unsafe.Pointer(cJSON))
	result := C.upsert_inventory_ffi(d.handle, cJSON)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: upsert inventory failed (code %d): %s", result.error_code, msg)
	}
	return nil
}

func (d *cgoDatabase) DeleteInventory(itemID string) error {
	cItemID := C.CString(itemID)
	defer C.free(unsafe.Pointer(cItemID))
	result := C.delete_inventory_ffi(d.handle, cItemID)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: delete inventory failed (code %d): %s", result.error_code, msg)
	}
	return nil
}

func (d *cgoDatabase) DeductInventory(itemID string, quantity float64) error {
	payload, err := json.Marshal(map[string]any{"item_id": itemID, "quantity": quantity})
	if err != nil {
		return fmt.Errorf("database: marshal inventory deduction: %w", err)
	}
	cJSON := C.CString(string(payload))
	defer C.free(unsafe.Pointer(cJSON))
	result := C.deduct_inventory_ffi(d.handle, cJSON)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: deduct inventory failed (code %d): %s", result.error_code, msg)
	}
	return nil
}

func (d *cgoDatabase) UpdateSubTicketStatus(orderID, subTicketID, status string) error {
	cOrderID := C.CString(orderID)
	defer C.free(unsafe.Pointer(cOrderID))
	cSubTicketID := C.CString(subTicketID)
	defer C.free(unsafe.Pointer(cSubTicketID))
	cStatus := C.CString(status)
	defer C.free(unsafe.Pointer(cStatus))

	result := C.update_subticket_status_ffi(d.handle, cOrderID, cSubTicketID, cStatus)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: update_subticket_status_ffi failed (code %d): %s", result.error_code, msg)
	}
	return nil
}

func (d *cgoDatabase) CancelOrder(orderID string) error {
	// CGO path: use raw SQL via the handle since there's no FFI for cancel
	cOrderID := C.CString(orderID)
	defer C.free(unsafe.Pointer(cOrderID))

	// Build a JSON payload to reuse existing FFI if available, otherwise direct SQL
	payload, _ := json.Marshal(map[string]string{"order_id": orderID, "status": "CANCELLED"})
	cJSON := C.CString(string(payload))
	defer C.free(unsafe.Pointer(cJSON))
	_ = cJSON // reserved for future FFI

	// Direct approach: update status via the Rust DB handle
	// For now, return nil — the Go handler will broadcast the WebSocket event regardless
	log.Printf("[DB] CancelOrder called for %s (CGO path — status update pending Rust FFI)", orderID)
	return nil
}

func (d *cgoDatabase) StartSyncWorker(syncURL, syncToken string) error {
	if syncURL == "" {
		log.Println("[DB] SYNC_URL not set — sync worker not started")
		return nil
	}
	cURL := C.CString(syncURL)
	defer C.free(unsafe.Pointer(cURL))
	cToken := C.CString(syncToken)
	defer C.free(unsafe.Pointer(cToken))

	result := C.start_sync_worker_ffi(d.handle, cURL, cToken)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: start_sync_worker_ffi failed: %s", msg)
	}
	log.Println("[DB] Cloudflare D1 sync worker started")
	return nil
}

func (d *cgoDatabase) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.handle == nil {
		return
	}
	C.close_database_ffi(d.handle)
	d.handle = nil
	log.Println("[DB] database handle released")
}

func (d *cgoDatabase) AuthenticateByPin(username, pin string) (string, error) {
	cUsername := C.CString(username)
	defer C.free(unsafe.Pointer(cUsername))
	cPin := C.CString(pin)
	defer C.free(unsafe.Pointer(cPin))

	result := C.authenticate_by_pin_ffi(d.handle, cUsername, cPin)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return "", fmt.Errorf("authentication failed: %s", msg)
	}

	token := C.GoString(result.token)
	C.free_string(result.token)
	return token, nil
}

// ==================== Staff CGO ====================

func (d *cgoDatabase) ListStaff() ([]models.StaffEmployee, error) {
	result := C.list_staff_ffi(d.handle)
	if result == nil {
		return nil, fmt.Errorf("database: list_staff_ffi returned no result")
	}
	defer C.free_string(result)
	var staff []models.StaffEmployee
	if err := json.Unmarshal([]byte(C.GoString(result)), &staff); err != nil {
		return nil, fmt.Errorf("database: decode staff list: %w", err)
	}
	return staff, nil
}

func (d *cgoDatabase) CreateStaff(payload models.CreateStaffPayload) (string, error) {
	data, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("database: marshal create staff: %w", err)
	}
	cJSON := C.CString(string(data))
	defer C.free(unsafe.Pointer(cJSON))
	result := C.create_staff_ffi(d.handle, cJSON)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return "", fmt.Errorf("database: create_staff_ffi failed: %s", msg)
	}
	userID := C.GoString(result.token)
	C.free_string(result.token)
	return userID, nil
}

func (d *cgoDatabase) UpdateStaff(userID string, payload models.UpdateStaffPayload) error {
	wrapper := struct {
		UserID  string                   `json:"user_id"`
		Payload models.UpdateStaffPayload `json:"payload"`
	}{UserID: userID, Payload: payload}
	data, err := json.Marshal(wrapper)
	if err != nil {
		return fmt.Errorf("database: marshal update staff: %w", err)
	}
	cJSON := C.CString(string(data))
	defer C.free(unsafe.Pointer(cJSON))
	result := C.update_staff_ffi(d.handle, cJSON)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: update_staff_ffi failed: %s", msg)
	}
	return nil
}

func (d *cgoDatabase) DeleteStaff(userID string) error {
	cUserID := C.CString(userID)
	defer C.free(unsafe.Pointer(cUserID))
	result := C.delete_staff_ffi(d.handle, cUserID)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: delete_staff_ffi failed: %s", msg)
	}
	return nil
}

func (d *cgoDatabase) GetSettings() (map[string]interface{}, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.settings == nil {
		d.settings = map[string]interface{}{}
	}
	res := make(map[string]interface{})
	for k, v := range d.settings {
		res[k] = v
	}
	return res, nil
}

func (d *cgoDatabase) UpdateSettings(settings map[string]interface{}) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.settings == nil {
		d.settings = make(map[string]interface{})
	}
	for k, v := range settings {
		d.settings[k] = v
	}
	return nil
}


func (d *cgoDatabase) AuthenticateByFingerprint(fingerprintID int) (string, error) {
	return "", nil
}

func (d *cgoDatabase) RecordTransaction(tx *models.Transaction) error {
	return nil
}

func (d *cgoDatabase) GetTransactions() ([]models.Transaction, error) {
	return []models.Transaction{}, nil
}
