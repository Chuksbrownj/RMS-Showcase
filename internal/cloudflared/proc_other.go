//go:build !windows

package cloudflared

import "syscall"

func hiddenSysProcAttr() *syscall.SysProcAttr {
	return nil
}
