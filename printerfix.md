# Printer Architecture and Troubleshooting Guide (printerfix.md)

This document serves as a persistent reference for how the RMS printing pipeline operates, specifically focusing on the USB/Windows Spooler implementation. It was created to prevent future regressions in the ESC/POS receipt generation pipeline.

## 1. The Printing Pipeline Overview

The RMS application supports multiple printer transport mechanisms, handled by `internal/printer/router.go`.
- **PROXY:** Uses an external device (like a tablet or phone app) to handle the physical printing.
- **BLUETOOTH / COM Port:** Bypasses the Windows Spooler entirely. It connects directly to the serial port (e.g., `COM5`) and pushes RAW ESC/POS data.
- **USB:** Uses the Native Windows Print Spooler (`spooler_windows.go`). This is the most complex pipeline and the focus of this guide.

## 2. USB Printing: The "Three Tries" Native Windows Spooler Implementation

When a job is sent to a USB printer (like the Xprinter XP-80), `router.go` calls `PrintViaSpooler` in `internal/printer/spooler_windows.go`. To ensure maximum compatibility across different Windows drivers, the system attempts three distinct methods sequentially:

### Try 1: `StartRawDocument`
- **How it works:** Uses `github.com/alexbrainman/printer` to initiate a raw data passthrough. Under the hood, this relies on the driver's default behavior (often defaulting to `XPS_PASS`).
- **Why it matters:** Fast and direct for modern drivers, but fails on older generic text or strictly ESC/POS drivers.

### Try 2: `StartDocument(..., "RAW")` [CRITICAL FOR ESC/POS & LOGOS]
- **How it works:** Explicitly forces the Windows Spooler to accept the `"RAW"` datatype, bypassing GDI (Graphical Device Interface) rendering.
- **Why it matters:** This is **absolutely essential** for correctly printing the backend logo, alignment formatting, and special characters (like the Naira `₦` symbol). Without this, the raw ESC/POS binary data (e.g., `\x1B@`, `\x1DV\x00`) gets corrupted or misinterpreted. **Never remove Try 2.**

### Try 3: `StartDocument(..., "TEXT")`
- **How it works:** Forces the `"TEXT"` datatype.
- **Why it matters:** A built-in fallback for drivers that strictly reject raw binary streams.

## 3. The Ultimate Text Fallback (Native Go vs `xprinter.exe`)

### Historical Context: The `xprinter.exe` Conflict
Historically, if all three native spooler tries failed, `router.go` would execute an external binary (`xprinter.exe`) via `os.CreateTemp` and `exec.Command`.
- **The Bug:** The project contained two conflicting binaries. The old `xprinter.exe` (1.18 MB) in the root expected `<path> <printer>`, while the newer `Xprinter.exe` (3.06 MB) in `bin/` required `--file <path>`. Depending on the working directory (e.g., running from `bin/`), the system would invoke the wrong executable with the wrong CLI arguments, resulting in `exit status 2` errors and silently failing prints. Furthermore, the 3.06 MB version only supported COM ports, breaking USB fallbacks completely.

### The Modern Native Solution
The external `xprinter.exe` dependency for USB text-fallback has been **completely eliminated**.
If `PrintViaSpooler` completely fails, the system now uses a **100% native Go fallback**:
1. `router.go` sanitizes the binary data using `sanitiseForXprinter(data)`, stripping all ESC/POS control characters, logos, and binary headers to leave only printable ASCII text.
2. It then calls `PrintTextViaSpooler(cleanName, text)` defined in `spooler_windows.go`.
3. This function natively opens the Windows Spooler and uses `StartDocument("TEXT")` to render the plain text using the Windows GDI. 

## 4. Troubleshooting Guide

**Symptom:** Receipts print with random garbage characters (e.g., `$$00???` or missing logos) and huge fonts.
**Cause:** The ESC/POS raw data is being rejected by the spooler (Try 1 and Try 2 are failing), causing the system to fall back to the native Text renderer, which attempts to print binary logo data as ASCII characters.
**Fix:** Ensure `Try 2: StartDocument(..., "RAW")` is present and active in `spooler_windows.go`. Verify the printer driver supports RAW passthrough (Check Windows "Print directly to the printer" settings).

**Symptom:** "exit status 2" in the server logs when testing a printer.
**Cause:** The code is attempting to call the deprecated `xprinter.exe` with mismatched CLI flags.
**Fix:** Ensure `router.go` does not use `exec.Command` for Windows USB printing. It should rely exclusively on the `github.com/alexbrainman/printer` module.

**Symptom:** "The data is invalid" error.
**Cause:** Windows Spooler rejected the `"RAW"` datatype.
**Fix:** Ensure the printer name matches perfectly and the driver is properly installed as an ESC/POS or generic text printer.
