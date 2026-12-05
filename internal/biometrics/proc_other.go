//go:build !windows

package biometrics

import "syscall"

// hiddenSysProcAttr returns nil on non-Windows platforms where HideWindow and
func hiddenSysProcAttr() *syscall.SysProcAttr {
	return nil
}
