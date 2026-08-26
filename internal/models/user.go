package models

import "time"

type Role string

const (
	RoleAdmin         Role = "ADMIN"
	RoleManager       Role = "MANAGER"
	RoleWaiter        Role = "WAITER"
	RoleChefBartender Role = "CHEF_BARTENDER"
)

type Permissions struct {
	CanManageSystem    bool       `json:"can_manage_system"`
	CanManageRBAC      bool       `json:"can_manage_rbac"`
	CanViewAllOrders   bool       `json:"can_view_all_orders"`
	CanOverridePrice   bool       `json:"can_override_price"`
	CanManageInventory bool       `json:"can_manage_inventory"`
	CanViewReports     bool       `json:"can_view_reports"`
	CanEntryOrders     bool       `json:"can_entry_orders"`
	CanViewOwnTables   bool       `json:"can_view_own_tables"`
	CanFulfillOrders   bool       `json:"can_fulfill_orders"`
	EntityAccess       []EntityID `json:"entity_access"`
}

type User struct {
	UserID      string      `json:"user_id"`
	Name        string      `json:"name"`
	Email       string      `json:"email"`
	Role        Role        `json:"role"`
	Permissions Permissions `json:"permissions"`
	CreatedAt   time.Time   `json:"created_at"`
}

var RolePermissions = map[Role]Permissions{
	RoleAdmin: {
		CanManageSystem: true, CanManageRBAC: true,
		CanViewAllOrders: true, CanOverridePrice: true,
		CanManageInventory: true, CanViewReports: true,
		CanEntryOrders: true, EntityAccess: []EntityID{EntityBar, EntityGrill, EntityRestaurant},
	},
	RoleManager: {
		CanViewAllOrders: true, CanOverridePrice: true,
		CanManageInventory: true, CanViewReports: true,
		CanEntryOrders: true, EntityAccess: []EntityID{EntityBar, EntityGrill, EntityRestaurant},
	},
	RoleWaiter: {
		CanEntryOrders: true, CanViewOwnTables: true,
		EntityAccess: []EntityID{EntityBar, EntityGrill, EntityRestaurant},
	},
	RoleChefBartender: {
		CanFulfillOrders: true,
	},
}
