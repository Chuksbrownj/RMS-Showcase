//go:build rust_bridge

package security

/*
#cgo linux   LDFLAGS: -L${SRCDIR}/../../cgo/lib -lrms_security -ldl -Wl,-rpath,${SRCDIR}/../../cgo/lib
#cgo darwin  LDFLAGS: -L${SRCDIR}/../../cgo/lib -lrms_security
#cgo windows LDFLAGS: -L${SRCDIR}/../../cgo/lib -lrms_security
#include "../../cgo/include/rms_security.h"
#include <stdlib.h>
*/
import "C"
import (
	"fmt"
	"unsafe"
)

func NewBridge() Bridge {
	return &cgoBridge{}
}

type cgoBridge struct{}

func (b *cgoBridge) ValidateJWT(token string) (string, bool, error) {
	if token == "" {
		return "", false, nil
	}
	cToken := C.CString(token)
	defer C.free(unsafe.Pointer(cToken))

	result := C.rms_validate_jwt(cToken, C.size_t(len(token)))
	if !bool(result.valid) {
		return "", false, nil
	}
	return C.GoString(&result.role[0]), true, nil
}

func (b *cgoBridge) SanitizeInput(input string) (string, error) {
	if input == "" {
		return "", nil
	}
	cInput := C.CString(input)
	defer C.free(unsafe.Pointer(cInput))

	result := C.rms_sanitize_input(cInput, C.size_t(len(input)))
	if !bool(result.ok) {
		return "", fmt.Errorf("security: sanitization failed")
	}
	outLen := C.int(result.output_len)
	if outLen > 4096 {
		outLen = 4096
	}
	return C.GoStringN(&result.output[0], outLen), nil
}

func (b *cgoBridge) SignTransaction(payload []byte) (string, error) {
	if len(payload) == 0 {
		return "", fmt.Errorf("security: empty payload")
	}
	result := C.rms_sign_transaction(
		(*C.uint8_t)(unsafe.Pointer(&payload[0])),
		C.size_t(len(payload)),
	)
	if !bool(result.ok) {
		return "", fmt.Errorf("security: signing failed")
	}
	sigLen := C.int(result.sig_len)
	if sigLen > 256 {
		sigLen = 256
	}
	return C.GoStringN(&result.signature[0], sigLen), nil
}
