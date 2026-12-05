//go:build windows

package main

import "syscall"

// hideWindowAttr detaches a spawned helper from any console so background
func hideWindowAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}
