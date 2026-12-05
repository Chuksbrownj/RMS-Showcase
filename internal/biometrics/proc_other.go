//go:build !windows

package biometrics

import "syscall"

// hiddenSysProcAttr returns nil on non-Windows platforms where HideWindow and
// CreationFlags do not exist on syscall.SysProcAttr.
func hiddenSysProcAttr() *syscall.SysProcAttr {
	return nil
}
