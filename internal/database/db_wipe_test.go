package database

import (
	"log"
	"testing"
)

func TestWipeQueue(t *testing.T) {
	db, err := Open("file:wipe_queue_test?mode=memory&cache=shared", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	err = db.EnqueueSyncOperation("wipe_operational_data", "INSERT", `{"command": "WIPE_OPERATIONAL_DATA"}`)
	if err != nil {
		log.Printf("ERROR queuing: %v", err)
		t.Fatal(err)
	}
}
