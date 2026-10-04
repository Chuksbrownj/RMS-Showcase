package models

import "time"

type Role string

const (
	RoleAdmin          Role = "ADMIN"
	RoleSuperadmin     Role = "SUPERADMIN"
	RoleManager        Role = "MANAGER"
	RoleWaiter         Role = "WAITER"
	RoleChefBartender  Role = "CHEF_BARTENDER"
	RoleRestaurantStaff Role = "RESTAURANT_STAFF"
	RoleBarGrillStaff  Role = "BAR_GRILL_STAFF"
	RoleKitchenStaff   Role = "KITCHEN_STAFF"
	RoleAIAssistant    Role = "AI_ASSISTANT"
)

type Permissions struct {
	CanManageSystem    bool         `json:"can_manage_system"`
	CanManageRBAC      bool         `json:"can_manage_rbac"`
	CanViewAllOrders   bool         `json:"can_view_all_orders"`
	CanOverridePrice   bool         `json:"can_override_price"`
	CanManageInventory bool         `json:"can_manage_inventory"`
	CanViewReports     bool         `json:"can_view_reports"`
	CanEntryOrders     bool         `json:"can_entry_orders"`
	CanViewOwnTables   bool         `json:"can_view_own_tables"`
	CanFulfillOrders   bool         `json:"can_fulfill_orders"`
	CanManageGlobal    bool         `json:"can_manage_global"` // Super Admin: see both workspaces
	WorkspaceAccess    []WorkspaceID `json:"workspace_access"` // Which workspaces this role can access
	EntityAccess       []EntityID   `json:"entity_access"`
}

type User struct {
	UserID              string      `json:"user_id"`
	Name                string      `json:"name"`
	Email               string      `json:"email"`
	Role                Role        `json:"role"`
	Permissions         Permissions `json:"permissions"`
	FingerprintTemplate string      `json:"fingerprint_template,omitempty"`
	CreatedAt           time.Time   `json:"created_at"`
}

type ManagerOverride struct {
	ID          string `json:"id"`
	Timestamp   int64  `json:"timestamp"` // Unix milliseconds
	ManagerID   string `json:"manager_id"`
	ManagerName string `json:"manager_name,omitempty"` // Joined from staff table
	OperatorID  string `json:"operator_id"`
	OperatorName string `json:"operator_name,omitempty"` // Joined from staff table
	WorkspaceID string `json:"workspace_id"`
	Action      string `json:"action"`
	Context     string `json:"context"` // JSON string or human readable
}

var RolePermissions = map[Role]Permissions{
	RoleAdmin: {
		CanManageSystem: true, CanManageRBAC: true,
		CanViewAllOrders: true, CanOverridePrice: true,
		CanManageInventory: true, CanViewReports: true,
		CanEntryOrders: true, CanManageGlobal: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityBar, EntityGrill, EntityRestaurant, EntityKitchen},
	},
	RoleSuperadmin: {
		CanManageSystem: true, CanManageRBAC: true,
		CanViewAllOrders: true, CanOverridePrice: true,
		CanManageInventory: true, CanViewReports: true,
		CanEntryOrders: true, CanManageGlobal: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityBar, EntityGrill, EntityRestaurant, EntityKitchen},
	},
	RoleManager: {
		CanViewAllOrders: true, CanOverridePrice: true,
		CanManageInventory: true, CanViewReports: true,
		CanEntryOrders: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityBar, EntityGrill, EntityRestaurant, EntityKitchen},
	},
	RoleWaiter: {
		CanEntryOrders: true, CanViewOwnTables: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityBar, EntityGrill, EntityRestaurant},
	},
	RoleChefBartender: {
		CanFulfillOrders: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityKitchen},
	},
	// Workspace-specific roles
	RoleRestaurantStaff: {
		CanEntryOrders: true, CanViewOwnTables: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant},
		EntityAccess:    []EntityID{EntityRestaurant, EntityKitchen},
	},
	RoleBarGrillStaff: {
		CanEntryOrders: true, CanViewOwnTables: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityBar, EntityGrill, EntityKitchen},
	},
	RoleKitchenStaff: {
		CanFulfillOrders: true,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityKitchen},
	},
	RoleAIAssistant: {
		CanEntryOrders: true, CanViewOwnTables: false,
		WorkspaceAccess: []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill},
		EntityAccess:    []EntityID{EntityRestaurant, EntityBar, EntityGrill},
	},
}
