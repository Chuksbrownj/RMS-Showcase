package orders

import (
	"github.com/officialmsc/rms/internal/models"
)

type InMemoryCatalog struct {
	prices map[string]float64
}

func NewInMemoryCatalog() *InMemoryCatalog {
	return &InMemoryCatalog{
		prices: map[string]float64{
			"beer_pint_01":    6.50,
			"cocktail_01":     14.00,
			"soft_drink_01":   4.00,
			"wine_01":         16.00,
			"burger_classic":  18.50,
			"grilled_ribs":    26.00,
			"grill_salad":     9.50,
			"pasta_bolognese": 22.00,
			"steak_250g":      38.00,
			"dessert_01":      11.00,
		},
	}
}

func (c *InMemoryCatalog) GetUnitPrice(itemID string, _ models.EntityID) (float64, error) {
	p, ok := c.prices[itemID]
	if !ok {
		// Fallback default price for custom or dynamically added items
		return 12.00, nil
	}
	return p, nil
}

