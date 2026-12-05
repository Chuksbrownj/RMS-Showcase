//go:build windows

package biometrics

import "syscall"

// hiddenSysProcAttr returns Windows process attributes that suppress the
func hiddenSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}
