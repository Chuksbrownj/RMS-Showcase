package models

import (
	"testing"
)

func TestRoleConstants(t *testing.T) {
	if RoleAdmin != "ADMIN" {
		t.Errorf("RoleAdmin: got %q", RoleAdmin)
	}
	if RoleManager != "MANAGER" {
		t.Errorf("RoleManager: got %q", RoleManager)
	}
	if RoleWaiter != "WAITER" {
		t.Errorf("RoleWaiter: got %q", RoleWaiter)
	}
	if RoleChefBartender != "CHEF_BARTENDER" {
		t.Errorf("RoleChefBartender: got %q", RoleChefBartender)
	}
}

func TestRolePermissions_AllRolesDefined(t *testing.T) {
	roles := []Role{RoleAdmin, RoleManager, RoleWaiter, RoleChefBartender}
	for _, role := range roles {
		if _, ok := RolePermissions[role]; !ok {
			t.Errorf("RolePermissions missing entry for %q", role)
		}
	}
}

func TestAdminHasFullPermissions(t *testing.T) {
	p := RolePermissions[RoleAdmin]
	if !p.CanManageSystem {
		t.Error("admin should CanManageSystem")
	}
	if !p.CanManageRBAC {
		t.Error("admin should CanManageRBAC")
	}
	if !p.CanViewAllOrders {
		t.Error("admin should CanViewAllOrders")
	}
	if !p.CanOverridePrice {
		t.Error("admin should CanOverridePrice")
	}
	if !p.CanManageInventory {
		t.Error("admin should CanManageInventory")
	}
	if !p.CanViewReports {
		t.Error("admin should CanViewReports")
	}
	if !p.CanEntryOrders {
		t.Error("admin should CanEntryOrders")
	}
}

func TestManagerPermissions(t *testing.T) {
	p := RolePermissions[RoleManager]
	if p.CanManageSystem {
		t.Error("manager should NOT CanManageSystem")
	}
	if p.CanManageRBAC {
		t.Error("manager should NOT CanManageRBAC")
	}
	if !p.CanViewAllOrders {
		t.Error("manager should CanViewAllOrders")
	}
	if !p.CanOverridePrice {
		t.Error("manager should CanOverridePrice")
	}
	if !p.CanManageInventory {
		t.Error("manager should CanManageInventory")
	}
}

func TestWaiterPermissions(t *testing.T) {
	p := RolePermissions[RoleWaiter]
	if p.CanManageSystem {
		t.Error("waiter should NOT CanManageSystem")
	}
	if p.CanViewAllOrders {
		t.Error("waiter should NOT CanViewAllOrders")
	}
	if !p.CanEntryOrders {
		t.Error("waiter should CanEntryOrders")
	}
	if !p.CanViewOwnTables {
		t.Error("waiter should CanViewOwnTables")
	}
}

func TestChefBartenderPermissions(t *testing.T) {
	p := RolePermissions[RoleChefBartender]
	if p.CanManageSystem {
		t.Error("chef/bartender should NOT CanManageSystem")
	}
	if p.CanEntryOrders {
		t.Error("chef/bartender should NOT CanEntryOrders")
	}
	if !p.CanFulfillOrders {
		t.Error("chef/bartender should CanFulfillOrders")
	}
}

func TestOrderSourceConstants(t *testing.T) {
	if SourceOnSitePOS != "ON_SITE_POS" {
		t.Errorf("SourceOnSitePOS: got %q", SourceOnSitePOS)
	}
	if SourceWaitstaffTablet != "WAITSTAFF_TABLET" {
		t.Errorf("SourceWaitstaffTablet: got %q", SourceWaitstaffTablet)
	}
}

func TestEntityIDConstants(t *testing.T) {
	if EntityBar != "BAR" {
		t.Errorf("EntityBar: got %q", EntityBar)
	}
	if EntityGrill != "GRILL" {
		t.Errorf("EntityGrill: got %q", EntityGrill)
	}
	if EntityRestaurant != "RESTAURANT" {
		t.Errorf("EntityRestaurant: got %q", EntityRestaurant)
	}
}

func TestOrderStatusConstants(t *testing.T) {
	statuses := []OrderStatus{
		OrderStatusPending, OrderStatusProcessing,
		OrderStatusFulfilled, OrderStatusCancelled,
	}
	expected := []string{"PENDING", "PROCESSING", "FULFILLED", "CANCELLED"}
	for i, s := range statuses {
		if string(s) != expected[i] {
			t.Errorf("status %d: got %q, want %q", i, s, expected[i])
		}
	}
}
