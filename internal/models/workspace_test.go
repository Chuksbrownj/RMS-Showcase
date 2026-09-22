package models

import (
	"testing"
)

func TestIsValidWorkspace(t *testing.T) {
	tests := []struct {
		input    WorkspaceID
		expected bool
	}{
		{WorkspaceRestaurant, true},
		{WorkspaceBarGrill, true},
		{"INVALID", false},
		{"", false},
		{"restaurant", false}, // case-sensitive
	}

	for _, tt := range tests {
		result := IsValidWorkspace(tt.input)
		if result != tt.expected {
			t.Errorf("IsValidWorkspace(%q) = %v, want %v", tt.input, result, tt.expected)
		}
	}
}

func TestIsValidProductGroup(t *testing.T) {
	tests := []struct {
		input    ProductGroup
		expected bool
	}{
		{ProductGroupFood, true},
		{ProductGroupBar, true},
		{ProductGroupStandard, true},
		{ProductGroup("INVALID"), false},
		{ProductGroup(""), false},
	}

	for _, tt := range tests {
		result := IsValidProductGroup(tt.input)
		if result != tt.expected {
			t.Errorf("IsValidProductGroup(%q) = %v, want %v", tt.input, result, tt.expected)
		}
	}
}

func TestWorkspaceDisplayName(t *testing.T) {
	tests := []struct {
		input    WorkspaceID
		expected string
	}{
		{WorkspaceRestaurant, "Restaurant"},
		{WorkspaceBarGrill, "Bar & Grill"},
		{"UNKNOWN", "UNKNOWN"},
	}

	for _, tt := range tests {
		result := WorkspaceDisplayName(tt.input)
		if result != tt.expected {
			t.Errorf("WorkspaceDisplayName(%q) = %q, want %q", tt.input, result, tt.expected)
		}
	}
}

func TestEntityKitchen(t *testing.T) {
	if EntityKitchen != "KITCHEN" {
		t.Errorf("EntityKitchen = %q, want %q", EntityKitchen, "KITCHEN")
	}
}

func TestOrderItemProductGroup(t *testing.T) {
	item := OrderItem{
		ItemID:       "item_123",
		EntityID:     EntityRestaurant,
		ProductGroup: ProductGroupStandard,
		Name:         "Generic Soda",
		Quantity:     2,
	}

	// Verify assignments
	if item.ProductGroup != ProductGroupStandard {
		t.Errorf("ProductGroup = %q, want %q", item.ProductGroup, ProductGroupStandard)
	}
}

func TestSubTicketOriginWorkspace(t *testing.T) {
	st := SubTicket{
		SubTicketID:     "sub_test",
		ParentOrderID:   "ord_test",
		EntityID:        EntityKitchen,
		OriginWorkspace: WorkspaceRestaurant,
	}

	if st.OriginWorkspace != WorkspaceRestaurant {
		t.Errorf("OriginWorkspace = %q, want %q", st.OriginWorkspace, WorkspaceRestaurant)
	}
}

func TestMasterOrderWorkspaceID(t *testing.T) {
	order := MasterOrder{
		OrderID:     "ord_test",
		WorkspaceID: WorkspaceBarGrill,
	}

	if order.WorkspaceID != WorkspaceBarGrill {
		t.Errorf("WorkspaceID = %q, want %q", order.WorkspaceID, WorkspaceBarGrill)
	}
}

func TestTransactionWorkspaceID(t *testing.T) {
	tx := Transaction{
		ID:          "tx_test",
		OrderID:     "ord_test",
		WorkspaceID: string(WorkspaceRestaurant),
	}

	if tx.WorkspaceID != string(WorkspaceRestaurant) {
		t.Errorf("WorkspaceID = %q, want %q", tx.WorkspaceID, WorkspaceRestaurant)
	}
}

func TestInventoryRecordProductGroup(t *testing.T) {
	item := InventoryRecord{
		ItemID:       "inv_1",
		EntityID:     "BAR",
		ProductGroup: ProductGroupBar,
		Name:         "Beer Pint",
		Quantity:     50,
	}

	if item.ProductGroup != ProductGroupBar {
		t.Errorf("ProductGroup = %q, want %q", item.ProductGroup, ProductGroupBar)
	}
}

func TestStaffEmployeeWorkspaceID(t *testing.T) {
	staff := StaffEmployee{
		ID:          "emp_test",
		Name:        "Test Staff",
		WorkspaceID: string(WorkspaceRestaurant),
	}

	if staff.WorkspaceID != string(WorkspaceRestaurant) {
		t.Errorf("WorkspaceID = %q, want %q", staff.WorkspaceID, WorkspaceRestaurant)
	}
}

func TestPermissionsWorkspaceAccess(t *testing.T) {
	// Admin should have access to both workspaces
	adminPerms := RolePermissions[RoleAdmin]
	if len(adminPerms.WorkspaceAccess) != 2 {
		t.Errorf("Admin WorkspaceAccess count = %d, want 2", len(adminPerms.WorkspaceAccess))
	}

	// Restaurant staff should only have Restaurant access
	restPerms := RolePermissions[RoleRestaurantStaff]
	if len(restPerms.WorkspaceAccess) != 1 {
		t.Errorf("Restaurant Staff WorkspaceAccess count = %d, want 1", len(restPerms.WorkspaceAccess))
	}
	if restPerms.WorkspaceAccess[0] != WorkspaceRestaurant {
		t.Errorf("Restaurant Staff WorkspaceAccess[0] = %q, want %q", restPerms.WorkspaceAccess[0], WorkspaceRestaurant)
	}

	// Bar & Grill staff should only have Bar & Grill access
	bgPerms := RolePermissions[RoleBarGrillStaff]
	if len(bgPerms.WorkspaceAccess) != 1 {
		t.Errorf("Bar & Grill Staff WorkspaceAccess count = %d, want 1", len(bgPerms.WorkspaceAccess))
	}
	if bgPerms.WorkspaceAccess[0] != WorkspaceBarGrill {
		t.Errorf("Bar & Grill Staff WorkspaceAccess[0] = %q, want %q", bgPerms.WorkspaceAccess[0], WorkspaceBarGrill)
	}

	// Kitchen staff should have access to both workspaces
	kitchenPerms := RolePermissions[RoleKitchenStaff]
	if len(kitchenPerms.WorkspaceAccess) != 2 {
		t.Errorf("Kitchen Staff WorkspaceAccess count = %d, want 2", len(kitchenPerms.WorkspaceAccess))
	}
}

func TestCreateOrderRequestWorkspaceID(t *testing.T) {
	req := CreateOrderRequest{
		WorkspaceID: WorkspaceRestaurant,
		Source:      SourceOnSitePOS,
		TableID:     "1",
	}

	if req.WorkspaceID != WorkspaceRestaurant {
		t.Errorf("WorkspaceID = %q, want %q", req.WorkspaceID, WorkspaceRestaurant)
	}
}
