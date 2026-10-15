package database

import (
	"testing"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/models"
)

func notifIDs(list []models.Notification) map[string]bool {
	ids := map[string]bool{}
	for _, n := range list {
		ids[n.ID] = true
	}
	return ids
}

// The notification bell is a workspace inbox: Restaurant and Bar & Grill
// managers must not read each other's alerts.
func TestGetUnreadNotificationsIsWorkspaceScoped(t *testing.T) {
	db, err := Open("file::memory:?cache=shared", "")
	if err != nil {
		t.Fatalf("open db: %v", err)
	}

	restaurantNotif := models.Notification{
		ID: uuid.NewString(), Type: "order", Message: "Restaurant order",
		WorkspaceID: string(models.WorkspaceRestaurant), Severity: "INFO",
	}
	barGrillNotif := models.Notification{
		ID: uuid.NewString(), Type: "order", Message: "Bar & Grill order",
		WorkspaceID: string(models.WorkspaceBarGrill), Severity: "INFO",
	}
	venueWideNotif := models.Notification{
		ID: uuid.NewString(), Type: "whatsapp", Message: "Unattributed message",
		WorkspaceID: "", Severity: "INFO",
	}
	for _, n := range []models.Notification{restaurantNotif, barGrillNotif, venueWideNotif} {
		n := n
		if err := db.AddNotification(&n); err != nil {
			t.Fatalf("add notification: %v", err)
		}
	}

	const user = "emp_manager"

	restaurant, err := db.GetUnreadNotifications(string(models.WorkspaceRestaurant), user, "MANAGER")
	if err != nil {
		t.Fatalf("restaurant unread: %v", err)
	}
	ids := notifIDs(restaurant)
	if !ids[restaurantNotif.ID] {
		t.Error("a manager must see their own workspace's notifications")
	}
	if ids[barGrillNotif.ID] {
		t.Error("Bar & Grill notifications must not appear in the Restaurant bell")
	}
	if ids[venueWideNotif.ID] {
		t.Error("an unscoped notification must not appear in a workspace bell")
	}

	barGrill, err := db.GetUnreadNotifications(string(models.WorkspaceBarGrill), user, "MANAGER")
	if err != nil {
		t.Fatalf("bar & grill unread: %v", err)
	}
	ids = notifIDs(barGrill)
	if !ids[barGrillNotif.ID] {
		t.Error("a Bar & Grill manager must see their own workspace's notifications")
	}
	if ids[restaurantNotif.ID] {
		t.Error("Restaurant notifications must not appear in the Bar & Grill bell")
	}

	// A global user covers the whole venue and legitimately sees both.
	global, err := db.GetUnreadNotifications("", user, "SUPERADMIN")
	if err != nil {
		t.Fatalf("global unread: %v", err)
	}
	ids = notifIDs(global)
	if !ids[restaurantNotif.ID] || !ids[barGrillNotif.ID] || !ids[venueWideNotif.ID] {
		t.Errorf("a global user must see every workspace's notifications, got %v", ids)
	}
}