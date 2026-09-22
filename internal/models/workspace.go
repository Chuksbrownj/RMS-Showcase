package models

// WorkspaceID identifies an independent business unit within the system.
// Every order, transaction, and workspace-scoped entity belongs to exactly one workspace.
//
// Invariant: Originating workspace == Settlement workspace.
// The Kitchen (fulfillment station) never owns a transaction.
type WorkspaceID string

const (
	WorkspaceRestaurant WorkspaceID = "RESTAURANT"
	WorkspaceBarGrill   WorkspaceID = "BAR_GRILL"
)

// ValidWorkspaces lists all recognized workspace identifiers.
var ValidWorkspaces = []WorkspaceID{WorkspaceRestaurant, WorkspaceBarGrill}

// IsValidWorkspace returns true if wid is a recognized workspace.
func IsValidWorkspace(wid WorkspaceID) bool {
	for _, v := range ValidWorkspaces {
		if wid == v {
			return true
		}
	}
	return false
}

// ProductGroup classifies an inventory item for POS visibility.
// Items with ProductGroupStandard appear in BOTH workspaces' POS views
// but are fulfilled by the Kitchen.
type ProductGroup string

const (
	ProductGroupFood          ProductGroup = "FOOD"
	ProductGroupDrinks        ProductGroup = "DRINKS"
	ProductGroupBar           ProductGroup = "BAR"
	ProductGroupGrill         ProductGroup = "GRILL"
	ProductGroupStandard      ProductGroup = "STANDARD"
	ProductGroupRawIngredients ProductGroup = "RAW_INGREDIENTS"
)

// ValidProductGroups lists all recognized product classifications.
var ValidProductGroups = []ProductGroup{
	ProductGroupFood,
	ProductGroupDrinks,
	ProductGroupBar,
	ProductGroupGrill,
	ProductGroupStandard,
	ProductGroupRawIngredients,
}

// IsValidProductGroup returns true if pg is a recognized product group.
func IsValidProductGroup(pg ProductGroup) bool {
	for _, v := range ValidProductGroups {
		if pg == v {
			return true
		}
	}
	return false
}

// WorkspaceDisplayName returns a human-readable label for a workspace.
func WorkspaceDisplayName(wid WorkspaceID) string {
	switch wid {
	case WorkspaceRestaurant:
		return "Restaurant"
	case WorkspaceBarGrill:
		return "Bar & Grill"
	default:
		return string(wid)
	}
}
