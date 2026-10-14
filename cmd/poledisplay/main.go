package main

import (
	"fmt"
	"os"

	"github.com/officialmsc/rms/internal/poledisplay"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Println("Usage: epos_rear_display.exe <price> [COM_PORT]")
		return
	}

	rawPrice := os.Args[1]
	success := poledisplay.UpdateHardwarePrice(rawPrice)
	if success {
		fmt.Printf("Updated pole display: %s\n", rawPrice)
	} else {
		fmt.Printf("Sent price to pole display: %s\n", rawPrice)
	}
}
