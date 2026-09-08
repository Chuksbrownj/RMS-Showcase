package middleware

import (
	"testing"

	"github.com/officialmsc/rms/internal/models"
)

func TestUserScope_CanAccessWorkspace(t *testing.T) {
	tests := []struct {
		name           string
		scope          *UserScope
		targetWorkspace string
		expected       bool
	}{
		{
			name: "Global admin can access Restaurant",
			scope: &UserScope{
				Role:    models.RoleAdmin,
				IsGlobal: true,
			},
			targetWorkspace: string(models.WorkspaceRestaurant),
			expected:       true,
		},
		{
			name: "Global admin can access Bar & Grill",
			scope: &UserScope{
				Role:    models.RoleAdmin,
				IsGlobal: true,
			},
			targetWorkspace: string(models.WorkspaceBarGrill),
			expected:       true,
		},
		{
			name: "Restaurant staff can access Restaurant",
			scope: &UserScope{
				Role:           models.RoleRestaurantStaff,
				WorkspaceScope: string(models.WorkspaceRestaurant),
			},
			targetWorkspace: string(models.WorkspaceRestaurant),
			expected:       true,
		},
		{
			name: "Restaurant staff CANNOT access Bar & Grill",
			scope: &UserScope{
				Role:           models.RoleRestaurantStaff,
				WorkspaceScope: string(models.WorkspaceRestaurant),
			},
			targetWorkspace: string(models.WorkspaceBarGrill),
			expected:       false,
		},
		{
			name: "Bar & Grill staff can access Bar & Grill",
			scope: &UserScope{
				Role:           models.RoleBarGrillStaff,
				WorkspaceScope: string(models.WorkspaceBarGrill),
			},
			targetWorkspace: string(models.WorkspaceBarGrill),
			expected:       true,
		},
		{
			name: "Bar & Grill staff CANNOT access Restaurant",
			scope: &UserScope{
				Role:           models.RoleBarGrillStaff,
				WorkspaceScope: string(models.WorkspaceBarGrill),
			},
			targetWorkspace: string(models.WorkspaceRestaurant),
			expected:       false,
		},
		{
			name: "Kitchen staff can access Restaurant (for Exclusive items)",
			scope: &UserScope{
				Role:      models.RoleKitchenStaff,
				IsKitchen: true,
			},
			targetWorkspace: string(models.WorkspaceRestaurant),
			expected:       true,
		},
		{
			name: "Kitchen staff can access Bar & Grill (for Exclusive items)",
			scope: &UserScope{
				Role:      models.RoleKitchenStaff,
				IsKitchen: true,
			},
			targetWorkspace: string(models.WorkspaceBarGrill),
			expected:       true,
		},
		{
			name: "Manager can access any workspace",
			scope: &UserScope{
				Role:    models.RoleManager,
				IsGlobal: true,
			},
			targetWorkspace: string(models.WorkspaceRestaurant),
			expected:       true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := tt.scope.CanAccessWorkspace(tt.targetWorkspace)
			if result != tt.expected {
				t.Errorf("CanAccessWorkspace(%q) = %v, want %v", tt.targetWorkspace, result, tt.expected)
			}
		})
	}
}

func TestUserScope_CanAccessFinancials(t *testing.T) {
	tests := []struct {
		name     string
		scope    *UserScope
		expected bool
	}{
		{
			name: "Admin can access financials",
			scope: &UserScope{
				Role:    models.RoleAdmin,
				IsGlobal: true,
			},
			expected: true,
		},
		{
			name: "Manager can access financials",
			scope: &UserScope{
				Role:    models.RoleManager,
				IsGlobal: true,
			},
			expected: true,
		},
		{
			name: "Restaurant staff CANNOT access financials",
			scope: &UserScope{
				Role:           models.RoleRestaurantStaff,
				WorkspaceScope: string(models.WorkspaceRestaurant),
			},
			expected: false,
		},
		{
			name: "Kitchen staff CANNOT access financials",
			scope: &UserScope{
				Role:      models.RoleKitchenStaff,
				IsKitchen: true,
			},
			expected: false,
		},
		{
			// GAP-B1: A Manager scoped to a workspace (workspace_id in JWT)
			// must be able to access financials within their workspace.
			name: "Workspace-scoped Manager CAN access financials within their workspace",
			scope: &UserScope{
				Role:           models.RoleManager,
				WorkspaceScope: string(models.WorkspaceRestaurant),
				IsGlobal:       false,
			},
			expected: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := tt.scope.CanAccessFinancials()
			if result != tt.expected {
				t.Errorf("CanAccessFinancials() = %v, want %v", result, tt.expected)
			}
		})
	}
}

func TestUserScope_CanManageStaff(t *testing.T) {
	tests := []struct {
		name     string
		scope    *UserScope
		expected bool
	}{
		{
			name: "Admin can manage staff",
			scope: &UserScope{
				Role:    models.RoleAdmin,
				IsGlobal: true,
			},
			expected: true,
		},
		{
			name: "Manager can manage staff",
			scope: &UserScope{
				Role:    models.RoleManager,
				IsGlobal: true,
			},
			expected: true,
		},
		{
			name: "Restaurant staff CANNOT manage staff",
			scope: &UserScope{
				Role:           models.RoleRestaurantStaff,
				WorkspaceScope: string(models.WorkspaceRestaurant),
			},
			expected: false,
		},
		{
			name: "Kitchen staff CANNOT manage staff",
			scope: &UserScope{
				Role:      models.RoleKitchenStaff,
				IsKitchen: true,
			},
			expected: false,
		},
		{
			// GAP-B1: A Manager scoped to a workspace can manage staff in that workspace.
			name: "Workspace-scoped Manager CAN manage staff within their workspace",
			scope: &UserScope{
				Role:           models.RoleManager,
				WorkspaceScope: string(models.WorkspaceBarGrill),
				IsGlobal:       false,
			},
			expected: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := tt.scope.CanManageStaff()
			if result != tt.expected {
				t.Errorf("CanManageStaff() = %v, want %v", result, tt.expected)
			}
		})
	}
}

func TestUserScope_CanManageSettings(t *testing.T) {
	tests := []struct {
		name     string
		scope    *UserScope
		expected bool
	}{
		{
			name: "Admin can manage settings",
			scope: &UserScope{
				Role:    models.RoleAdmin,
				IsGlobal: true,
			},
			expected: true,
		},
		{
			name: "Restaurant staff CANNOT manage settings",
			scope: &UserScope{
				Role:           models.RoleRestaurantStaff,
				WorkspaceScope: string(models.WorkspaceRestaurant),
			},
			expected: false,
		},
		{
			// GAP-B1: A Manager scoped to a workspace can manage settings for that workspace.
			name: "Workspace-scoped Manager CAN manage settings within their workspace",
			scope: &UserScope{
				Role:           models.RoleManager,
				WorkspaceScope: string(models.WorkspaceRestaurant),
				IsGlobal:       false,
			},
			expected: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := tt.scope.CanManageSettings()
			if result != tt.expected {
				t.Errorf("CanManageSettings() = %v, want %v", result, tt.expected)
			}
		})
	}
}

func TestRolePermissions_WorkspaceAccess(t *testing.T) {
	// Verify each role has correct workspace access
	tests := []struct {
		role            models.Role
		expectedAccess  []models.WorkspaceID
		expectedGlobal  bool
		expectedKitchen bool
	}{
		{
			role:           models.RoleAdmin,
			expectedAccess: []models.WorkspaceID{models.WorkspaceRestaurant, models.WorkspaceBarGrill},
			expectedGlobal: true,
		},
		{
			role:           models.RoleManager,
			expectedAccess: []models.WorkspaceID{models.WorkspaceRestaurant, models.WorkspaceBarGrill},
			expectedGlobal: true,
		},
		{
			role:           models.RoleRestaurantStaff,
			expectedAccess: []models.WorkspaceID{models.WorkspaceRestaurant},
			expectedGlobal: false,
		},
		{
			role:           models.RoleBarGrillStaff,
			expectedAccess: []models.WorkspaceID{models.WorkspaceBarGrill},
			expectedGlobal: false,
		},
		{
			role:           models.RoleKitchenStaff,
			expectedAccess: []models.WorkspaceID{models.WorkspaceRestaurant, models.WorkspaceBarGrill},
			expectedGlobal: false,
		},
	}

	for _, tt := range tests {
		t.Run(string(tt.role), func(t *testing.T) {
			perms, ok := models.RolePermissions[tt.role]
			if !ok {
				t.Fatalf("Role %s not found in RolePermissions", tt.role)
			}

			if len(perms.WorkspaceAccess) != len(tt.expectedAccess) {
				t.Errorf("WorkspaceAccess count = %d, want %d", len(perms.WorkspaceAccess), len(tt.expectedAccess))
			}

			for i, ws := range tt.expectedAccess {
				if i < len(perms.WorkspaceAccess) && perms.WorkspaceAccess[i] != ws {
					t.Errorf("WorkspaceAccess[%d] = %q, want %q", i, perms.WorkspaceAccess[i], ws)
				}
			}
		})
	}
}

func TestKitchenScope_Isolation(t *testing.T) {
	// Kitchen staff should have limited access
	kitchenScope := &UserScope{
		Role:      models.RoleKitchenStaff,
		IsKitchen: true,
	}

	// Kitchen CAN access both workspaces (for fulfillment)
	if !kitchenScope.CanAccessWorkspace(string(models.WorkspaceRestaurant)) {
		t.Error("Kitchen staff should access Restaurant for Exclusive items")
	}
	if !kitchenScope.CanAccessWorkspace(string(models.WorkspaceBarGrill)) {
		t.Error("Kitchen staff should access Bar & Grill for Exclusive items")
	}

	// Kitchen CANNOT access financials
	if kitchenScope.CanAccessFinancials() {
		t.Error("Kitchen staff should NOT access financial data")
	}

	// Kitchen CANNOT manage staff
	if kitchenScope.CanManageStaff() {
		t.Error("Kitchen staff should NOT manage staff")
	}

	// Kitchen CANNOT manage settings
	if kitchenScope.CanManageSettings() {
		t.Error("Kitchen staff should NOT manage settings")
	}
}

func TestWorkspaceScope_Isolation(t *testing.T) {
	// Restaurant staff isolation
	restScope := &UserScope{
		Role:           models.RoleRestaurantStaff,
		WorkspaceScope: string(models.WorkspaceRestaurant),
	}

	// Restaurant staff CAN access Restaurant
	if !restScope.CanAccessWorkspace(string(models.WorkspaceRestaurant)) {
		t.Error("Restaurant staff should access Restaurant")
	}

	// Restaurant staff CANNOT access Bar & Grill
	if restScope.CanAccessWorkspace(string(models.WorkspaceBarGrill)) {
		t.Error("Restaurant staff should NOT access Bar & Grill")
	}

	// Bar & Grill staff isolation
	bgScope := &UserScope{
		Role:           models.RoleBarGrillStaff,
		WorkspaceScope: string(models.WorkspaceBarGrill),
	}

	// Bar & Grill staff CAN access Bar & Grill
	if !bgScope.CanAccessWorkspace(string(models.WorkspaceBarGrill)) {
		t.Error("Bar & Grill staff should access Bar & Grill")
	}

	// Bar & Grill staff CANNOT access Restaurant
	if bgScope.CanAccessWorkspace(string(models.WorkspaceRestaurant)) {
		t.Error("Bar & Grill staff should NOT access Restaurant")
	}
}
