//go:build windows

package main

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	singleInstanceMutexName    = `Local\RMS-POS-SingleInstance-v1`
	cfdSingleInstanceMutexName = `Local\RMS-POS-CFD-SingleInstance-v1`
)

const (
	mbOK              = 0x00000000
	mbIconError       = 0x00000010
	mbIconWarning     = 0x00000030
	mbIconInformation = 0x00000040
	mbSetForeground   = 0x00010000
	mbTopMost         = 0x00040000
)

var (
	user32DLL           = windows.NewLazySystemDLL("user32.dll")
	procMessageBoxW     = user32DLL.NewProc("MessageBoxW")
	procFindWindowW     = user32DLL.NewProc("FindWindowW")
	procSetForeground   = user32DLL.NewProc("SetForegroundWindow")
	procShowWindow      = user32DLL.NewProc("ShowWindow")
)

// acquireSingleInstance attempts to acquire the named Windows mutex.
// Returns a release func, whether the mutex was successfully acquired, and any error.
func acquireSingleInstance(mutexName string) (func(), bool, error) {
	name, err := windows.UTF16PtrFromString(mutexName)
	if err != nil {
		return nil, false, err
	}

	handle, err := windows.CreateMutex(nil, false, name)
	if err != nil {
		if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
			if handle != 0 {
				_ = windows.CloseHandle(handle)
			}
			return nil, false, nil
		}
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		return nil, false, err
	}

	release := func() {
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
	}
	return release, true, nil
}

// focusExistingWindow looks for an active RMS window and restores it to the foreground.
func focusExistingWindow() {
	windowTitles := []string{"RMS POS System", "RMS POS Smart Client"}
	for _, title := range windowTitles {
		titlePtr, err := windows.UTF16PtrFromString(title)
		if err == nil {
			hwnd, _, _ := procFindWindowW.Call(0, uintptr(unsafe.Pointer(titlePtr)))
			if hwnd != 0 {
				procShowWindow.Call(hwnd, 9) // SW_RESTORE = 9
				procSetForeground.Call(hwnd)
				return
			}
		}
	}
}

func showNativeMessageBox(title, text string, flags uint32) {
	titlePtr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return
	}
	textPtr, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return
	}
	_, _, _ = procMessageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(textPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		uintptr(flags|mbTopMost|mbSetForeground),
	)
}

func showNativeInfoBox(title, text string) {
	showNativeMessageBox(title, text, mbOK|mbIconInformation)
}

func showNativeErrorBox(title, text string) {
	showNativeMessageBox(title, text, mbOK|mbIconError)
}

