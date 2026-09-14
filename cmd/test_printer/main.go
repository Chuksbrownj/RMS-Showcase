package main

import (
	"fmt"
	"os/exec"
	"strings"
)

func main() {
	printerName := "POS-80"
	cmd := exec.Command("powershell", "-NoProfile", "-Command", fmt.Sprintf("(Get-Printer -Name '%s').PrinterStatus", printerName))
	out, err := cmd.Output()
	fmt.Printf("err: %v\n", err)
	fmt.Printf("out: %q\n", out)
	status := strings.TrimSpace(string(out))
	fmt.Printf("status: %q\n", status)
}
