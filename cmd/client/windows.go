//go:build windows

package main

import (
	"errors"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Use the same mutex as the native app so that Native and Client block each
// other: only one RMS POS window can run on this machine at a time.
const singleInstanceMutexName = `Local\RMS-POS-SingleInstance-v1`

const (
	mbOK              = 0x00000000
	mbIconError       = 0x00000010
	mbIconWarning     = 0x00000030
	mbIconInformation = 0x00000040
	mbSetForeground   = 0x00010000
	mbTopMost         = 0x00040000
)

var (
	user32client        = windows.NewLazySystemDLL("user32.dll")
	messageBoxW         = user32client.NewProc("MessageBoxW")
	procFindWindowWC    = user32client.NewProc("FindWindowW")
	procSetForegroundC  = user32client.NewProc("SetForegroundWindow")
	procShowWindowC     = user32client.NewProc("ShowWindow")
)

// acquireSingleInstance returns a release function and whether this process
// owns the per-session mutex. If another instance (native or client) is
// already running, the caller should show a clear message and exit.
func acquireSingleInstance() (func(), bool, error) {
	name, err := windows.UTF16PtrFromString(singleInstanceMutexName)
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
			hwnd, _, _ := procFindWindowWC.Call(0, uintptr(unsafe.Pointer(titlePtr)))
			if hwnd != 0 {
				procShowWindowC.Call(hwnd, 9) // SW_RESTORE = 9
				procSetForegroundC.Call(hwnd)
				return
			}
		}
	}
}

func showMessageBox(title, text string, flags uint32) {
	titlePtr, err := windows.UTF16PtrFromString(title)
	if err != nil {
		return
	}
	textPtr, err := windows.UTF16PtrFromString(text)
	if err != nil {
		return
	}
	// Win32 MessageBoxW(hWnd, lpText, lpCaption, uType) — 4 args.
	_, _, _ = messageBoxW.Call(
		0,
		uintptr(unsafe.Pointer(textPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		uintptr(flags|mbTopMost|mbSetForeground),
	)
}

func showErrorBox(title, text string) {
	showMessageBox(title, text, mbOK|mbIconError)
}

func showWarningBox(title, text string) {
	showMessageBox(title, text, mbOK|mbIconWarning)
}

func showInfoBox(title, text string) {
	showMessageBox(title, text, mbOK|mbIconInformation)
}
