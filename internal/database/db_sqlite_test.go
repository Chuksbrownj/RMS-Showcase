package database

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/officialmsc/rms/internal/models"
	"github.com/stretchr/testify/assert"
)

func TestHasCompletedShiftToday(t *testing.T) {
	db, _ := Open("file::memory:?cache=shared", "")

	staffID := "test_staff_1"
	
	// Create a shift for today
	now := time.Now()
	shift := &models.Shift{
		ID:             uuid.NewString(),
		StaffID:        staffID,
		ClockInTime:    now,
		Status:         models.ShiftStatusOpen,
		LatenessMins:   0,
		IsLate:         false,
		ShiftLabel:     "Morning",
		ScheduledStart: "09:00",
		ScheduledEnd:   "17:00",
	}

	err := db.CreateShift(shift)
	assert.NoError(t, err)

	// Check before clock out
	completed, err := db.HasCompletedShiftToday(staffID)
	assert.NoError(t, err)
	assert.False(t, completed, "Should be false before clock out")

	// Clock out
	err = db.CloseShift(shift.ID, now.Add(4*time.Hour), 0, false)
	assert.NoError(t, err)

	// Check after clock out
	completed, err = db.HasCompletedShiftToday(staffID)
	assert.NoError(t, err)
	assert.True(t, completed, "Should be true after clock out")
}

func TestInventoryWorkspaceIsolationAndOneTimeSeeding(t *testing.T) {
	dbPath := t.TempDir() + "/inv_scope_test.db"
	db, err := Open(dbPath, "")
	assert.NoError(t, err)

	// Add a Bar & Grill raw ingredient and drink
	err = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "bg_raw_1",
		EntityID:          "GRILL",
		ProductGroup:      models.ProductGroupRawIngredients,
		Name:              "Suya Spice Mix",
		Quantity:          15,
		Unit:              "kg",
		CostPriceCents:    50000,
		SellingPriceCents: 0,
		IsRawIngredient:   true,
		WorkspaceID:       "BAR_GRILL",
	})
	assert.NoError(t, err)

	err = db.UpsertInventory(models.InventoryRecord{
		ItemID:            "res_food_whiterice",
		EntityID:          "RESTAURANT",
		ProductGroup:      models.ProductGroupFood,
		Name:              "White Rice",
		Quantity:          40,
		Unit:              "pcs",
		CostPriceCents:    40000,
		SellingPriceCents: 100000,
		WorkspaceID:       "RESTAURANT",
	})
	assert.NoError(t, err)

	resItems, err := db.ListInventoryScoped("RESTAURANT", false)
	assert.NoError(t, err)
	for _, it := range resItems {
		assert.NotEqual(t, "bg_raw_1", it.ItemID, "Bar & Grill raw ingredient must not leak into Restaurant workspace")
		assert.NotEqual(t, "BAR_GRILL", it.WorkspaceID, "Bar & Grill workspace items must not appear in Restaurant workspace")
	}

	bgItems, err := db.ListInventoryScoped("BAR_GRILL", false)
	assert.NoError(t, err)
	for _, it := range bgItems {
		assert.NotEqual(t, "res_food_whiterice", it.ItemID, "Restaurant food item must not leak into Bar & Grill workspace")
		assert.NotEqual(t, "RESTAURANT", it.WorkspaceID, "Restaurant workspace items must not appear in Bar & Grill workspace")
	}

	// Delete all inventory items and verify reopening DB does not resurrect deleted demo items
	allItems, err := db.ListInventory()
	assert.NoError(t, err)
	for _, it := range allItems {
		assert.NoError(t, db.DeleteInventory(it.ItemID))
	}
	db.Close()

	db2, err := Open(dbPath, "")
	assert.NoError(t, err)
	defer db2.Close()
	afterReopen, err := db2.ListInventory()
	assert.NoError(t, err)
	assert.Len(t, afterReopen, 0, "Deleted demo inventory must not reappear after server restart")
}
