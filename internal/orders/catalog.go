package orders

import (
	"fmt"

	"github.com/officialmsc/rms/internal/models"
)

type InMemoryCatalog struct {
	prices map[string]float64
}

func NewInMemoryCatalog() *InMemoryCatalog {
	return &InMemoryCatalog{
		prices: map[string]float64{
			"beer_pint_01":    4.50,
			"cocktail_01":     9.00,
			"soft_drink_01":   2.50,
			"burger_classic":  12.00,
			"grilled_ribs":    18.50,
			"grill_salad":     8.00,
			"pasta_bolognese": 14.00,
			"steak_250g":      24.00,
			"dessert_01":      6.50,
		},
	}
}

func (c *InMemoryCatalog) GetUnitPrice(itemID string, _ models.EntityID) (float64, error) {
	p, ok := c.prices[itemID]
	if !ok {
		return 0, fmt.Errorf("item %q not found in catalog", itemID)
	}
	return p, nil
}
