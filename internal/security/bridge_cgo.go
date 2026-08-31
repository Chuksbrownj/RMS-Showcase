//go:build rust_bridge

package security

/*
#cgo linux   LDFLAGS: -L${SRCDIR}/../../cgo/lib -lepos_core -ldl -Wl,-rpath,${SRCDIR}/../../cgo/lib
#cgo darwin  LDFLAGS: -L${SRCDIR}/../../cgo/lib -lepos_core
#cgo windows LDFLAGS: -L${SRCDIR}/../../cgo/lib -lepos_core
#include "../../cgo/include/epos_core.h"
#include <stdlib.h>
*/
import "C"
import (
	"fmt"
	"sync"
	"unsafe"
)

var initOnce sync.Once

func NewBridge() Bridge {
	return &cgoBridge{}
}

type cgoBridge struct{}

func (b *cgoBridge) ValidateJWT(token string) (string, bool, error) {
	if token == "" {
		return "", false, nil
	}
	initOnce.Do(func() { C.init_core() })

	cToken := C.CString(token)
	defer C.free(unsafe.Pointer(cToken))

	result := C.verify_session_token_ffi(cToken)

	if result.user_id != nil {
		defer C.free_string(result.user_id)
	}
	if result.error_message != nil {
		defer C.free_string(result.error_message)
	}

	if !bool(result.valid) {
		msg := ""
		if result.error_message != nil {
			msg = C.GoString(result.error_message)
		}
		fmt.Printf("[JWT] verify_session_token_ffi failed: %s\n", msg)
		return "", false, nil
	}

	role := ""
	if result.role != nil {
		role = C.GoString(result.role)
		C.free_string(result.role)
	}
	return role, true, nil
}

func (b *cgoBridge) SanitizeInput(input string) (string, error) {
	if input == "" {
		return "", nil
	}
	initOnce.Do(func() { C.init_core() })

	cInput := C.CString(input)
	defer C.free(unsafe.Pointer(cInput))

	out := C.sanitize_input_ffi(cInput)
	if out == nil {
		return "", fmt.Errorf("security: sanitization failed")
	}
	defer C.free_string(out)
	return C.GoString(out), nil
}

func (b *cgoBridge) SignTransaction(payload []byte) (string, error) {
	if len(payload) == 0 {
		return "", fmt.Errorf("security: empty payload")
	}
	initOnce.Do(func() { C.init_core() })

	cPayload := C.CString(string(payload))
	defer C.free(unsafe.Pointer(cPayload))

	sig := C.sign_transaction_ffi(cPayload)
	if sig == nil {
		return "", fmt.Errorf("security: signing failed")
	}
	defer C.free_string(sig)
	return C.GoString(sig), nil
}
