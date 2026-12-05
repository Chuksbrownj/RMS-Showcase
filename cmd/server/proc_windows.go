//go:build windows

package main

import "syscall"

// hideWindowAttr detaches a spawned helper from any console so background
// services (whatsapp-agent-desktop.exe) never pop a window over the POS UI.
// CREATE_NO_WINDOW is required as well as HideWindow: a console-subsystem child
// of a GUI process otherwise gets a fresh console allocated on screen.
func hideWindowAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}
