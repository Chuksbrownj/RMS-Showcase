package database

import (
	"log"
	"testing"
)

func TestWipeQueue(t *testing.T) {
	db, err := Open("../../rms_local.db", "")
	if err != nil {
		t.Fatal(err)
	}

	err = db.EnqueueSyncOperation("wipe_operational_data", "INSERT", `{"command": "WIPE_OPERATIONAL_DATA"}`)
	if err != nil {
		log.Printf("ERROR queuing: %v", err)
		t.Fatal(err)
	}
}
