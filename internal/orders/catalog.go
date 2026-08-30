package orders

import (
	"github.com/officialmsc/rms/internal/models"
)

type InMemoryCatalog struct {
	items map[string]struct {
		name  string
		price float64
	}
}

func NewInMemoryCatalog() *InMemoryCatalog {
	return &InMemoryCatalog{
		items: map[string]struct {
			name  string
			price float64
		}{
			"beer_pint_01":    {"Craft IPA (Pint)", 6.50},
			"cocktail_01":     {"Midnight Negroni", 14.00},
			"soft_drink_01":   {"San Pellegrino Sparkling", 4.00},
			"wine_01":         {"Reserve Pinot Noir", 16.00},
			"burger_classic":  {"Truffle Angus Burger", 18.50},
			"grilled_ribs":    {"Smoked Bourbon Ribs", 26.00},
			"grill_salad":     {"Charred Caesar Salad", 9.50},
			"pasta_bolognese": {"Wild Mushroom Tagliatelle", 22.00},
			"steak_250g":      {"Dry-Aged Tomahawk (250g)", 38.00},
			"dessert_01":      {"Dark Chocolate Fondant", 11.00},
		},
	}
}

func (c *InMemoryCatalog) GetUnitPrice(itemID string, _ models.EntityID) (float64, error) {
	item, ok := c.items[itemID]
	if !ok {
		// Fallback default price for custom or dynamically added items
		return 12.00, nil
	}
	return item.price, nil
}

func (c *InMemoryCatalog) GetItemName(itemID string) string {
	if item, ok := c.items[itemID]; ok {
		return item.name
	}
	return itemID
}
