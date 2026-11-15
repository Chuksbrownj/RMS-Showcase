package database

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestInventoryProductGroupsAndScopedListing(t *testing.T) {
	tempDir := t.TempDir()
	dbPath := filepath.Join(tempDir, "test_inv.db")
	defer os.RemoveAll(tempDir)

	db, err := Open(dbPath, "")
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	defer db.Close()

	// 1. Verify Exclusive items seeded as STANDARD
	restaurantItems, err := db.ListInventoryScoped("RESTAURANT", false)
	if err != nil {
		t.Fatalf("ListInventoryScoped RESTAURANT failed: %v", err)
	}
	barGrillItems, err := db.ListInventoryScoped("BAR_GRILL", false)
	if err != nil {
		t.Fatalf("ListInventoryScoped BAR_GRILL failed: %v", err)
	}

	foundExclusiveRestaurant := false
	for _, it := range restaurantItems {
		if it.ItemID == "exclusive_nkwobi" || it.ItemID == "exclusive_peppersoup" {
			foundExclusiveRestaurant = true
			if it.ProductGroup != models.ProductGroupStandard {
				t.Errorf("expected exclusive item %s to have product_group STANDARD, got %s", it.ItemID, it.ProductGroup)
			}
		}
	}
	if !foundExclusiveRestaurant {
		t.Errorf("expected exclusive items to appear in RESTAURANT workspace")
	}

	foundExclusiveBarGrill := false
	for _, it := range barGrillItems {
		if it.ItemID == "exclusive_nkwobi" || it.ItemID == "exclusive_peppersoup" {
			foundExclusiveBarGrill = true
			if it.ProductGroup != models.ProductGroupStandard {
				t.Errorf("expected exclusive item %s to have product_group STANDARD, got %s", it.ItemID, it.ProductGroup)
			}
		}
	}
	if !foundExclusiveBarGrill {
		t.Errorf("expected exclusive items to appear in BAR_GRILL workspace")
	}

	// 2. Test updating 7UP to DRINKS
	upItem := models.InventoryRecord{
		ItemID:            "inv_7up_test",
		EntityID:          "RESTAURANT",
		ProductGroup:      models.ProductGroupDrinks,
		Name:              "7UP",
		Quantity:          50,
		Unit:              "pcs",
		SellingPriceCents: 70000,
	}
	if err := db.UpsertInventory(upItem); err != nil {
		t.Fatalf("UpsertInventory failed: %v", err)
	}

	gotItem, err := db.GetInventoryItem("inv_7up_test")
	if err != nil {
		t.Fatalf("GetInventoryItem failed: %v", err)
	}
	if gotItem.ProductGroup != models.ProductGroupDrinks {
		t.Errorf("expected product_group DRINKS, got %s", gotItem.ProductGroup)
	}

	// 3. Test MenuSegment persistence & alias normalization
	customDish := models.InventoryRecord{
		ItemID:            "inv_beans_test",
		EntityID:          "RESTAURANT",
		ProductGroup:      "FOOD",
		Name:              "Beans",
		MenuSegment:       "side & extras",
		Quantity:          20,
		Unit:              "plate",
		SellingPriceCents: 70000,
	}
	if err := db.UpsertInventory(customDish); err != nil {
		t.Fatalf("UpsertInventory customDish failed: %v", err)
	}
	gotCustom, err := db.GetInventoryItem("inv_beans_test")
	if err != nil {
		t.Fatalf("GetInventoryItem customDish failed: %v", err)
	}
	if gotCustom.MenuSegment != models.SegmentSidesExtras {
		t.Errorf("expected normalized menu_segment %q, got %q", models.SegmentSidesExtras, gotCustom.MenuSegment)
	}
}
