//go:build !windows

package poledisplay

import "syscall"

func hiddenSysProcAttr() *syscall.SysProcAttr {
	return nil
}

func queryRegistryComPorts() []string {
	return nil
}
