package models

// WorkspaceID identifies an independent business unit within the system.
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
