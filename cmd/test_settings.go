package main

import (
	"fmt"
	"github.com/officialmsc/rms/internal/database"
)

func main() {
	db, err := database.NewSQLiteDB("C:\\Users\\HP Zbook Studio\\Desktop\\RMS\\RMS\\rms.db")
	if err != nil {
		fmt.Println("Error:", err)
		return
	}
	settings, _ := db.GetSettings()
	if hwRaw, ok := settings["hardware"]; ok {
		if hwMap, ok := hwRaw.(map[string]interface{}); ok {
			fmt.Printf("exclusivePrinters type: %T\n", hwMap["exclusivePrinters"])
			fmt.Printf("exclusivePrinters value: %v\n", hwMap["exclusivePrinters"])
		}
	}
}
