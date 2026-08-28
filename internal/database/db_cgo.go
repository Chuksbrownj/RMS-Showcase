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
	handle *C.DbHandle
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
	return &cgoDatabase{handle: handle}, nil
}

func (d *cgoDatabase) PersistOrder(order *models.MasterOrder) error {
	type payload struct {
		Order *models.MasterOrder  `json:"order"`
		Items []models.OrderItem   `json:"items"`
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

func (d *cgoDatabase) UpdateOrderStatus(orderID, status string) error {
	cOrderID := C.CString(orderID)
	defer C.free(unsafe.Pointer(cOrderID))
	cStatus := C.CString(status)
	defer C.free(unsafe.Pointer(cStatus))

	result := C.update_order_status_ffi(d.handle, cOrderID, cStatus)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: update_order_status_ffi failed (code %d): %s", result.error_code, msg)
	}
	return nil
}

func (d *cgoDatabase) StartSyncWorker(supabaseURL, apiKey string) error {
	if supabaseURL == "" {
		log.Println("[DB] SUPABASE_URL not set — sync worker not started")
		return nil
	}
	cURL := C.CString(supabaseURL)
	defer C.free(unsafe.Pointer(cURL))
	cKey := C.CString(apiKey)
	defer C.free(unsafe.Pointer(cKey))

	result := C.start_sync_worker_ffi(d.handle, cURL, cKey)
	if !bool(result.success) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
			C.free_string(result.error_message)
		}
		return fmt.Errorf("database: start_sync_worker_ffi failed: %s", msg)
	}
	log.Println("[DB] Supabase sync worker started")
	return nil
}

func (d *cgoDatabase) Close() {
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
