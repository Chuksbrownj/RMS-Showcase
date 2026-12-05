//go:build windows

package poledisplay

import (
	"syscall"

	"golang.org/x/sys/windows/registry"
)

func hiddenSysProcAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{HideWindow: true}
}

func queryRegistryComPorts() []string {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DEVICEMAP\SERIALCOMM`, registry.QUERY_VALUE)
	if err != nil {
		return nil
	}
	defer key.Close()

	names, err := key.ReadValueNames(0)
	if err != nil {
		return nil
	}
	var ports []string
	for _, name := range names {
		if val, _, err := key.GetStringValue(name); err == nil {
			ports = append(ports, val)
		}
	}
	return ports
}
