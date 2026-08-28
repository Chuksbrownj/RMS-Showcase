INSERT OR IGNORE INTO inventory_stock
    (item_id, entity_id, name, quantity, unit, low_stock_threshold, sku,
     cost_price_cents, selling_price_cents, image, is_raw_ingredient, recipe_json)
VALUES
    ('raw_patty_01', 'GRILL', 'Prime Beef Patty (180g)', 45, 'pcs', 15, 'RAW-PATTY-01', 320, 0, '', 1, '[]'),
    ('raw_bun_01', 'GRILL', 'Artisan Brioche Buns', 60, 'pcs', 20, 'RAW-BUN-01', 55, 0, '', 1, '[]'),
    ('raw_gin_01', 'BAR', 'Artisanal Dry Gin', 14, 'L', 4, 'RAW-GIN-01', 1650, 0, '', 1, '[]'),
    ('beer_pint_01', 'BAR', 'Craft IPA (Pint)', 48, 'pcs', 12, 'BAR-001-IPA', 210, 650, '', 0, '[]'),
    ('cocktail_01', 'BAR', 'Midnight Negroni', 32, 'pcs', 8, 'BAR-002-NEG', 420, 1400, '', 0, '[{"ingredientId":"raw_gin_01","quantity":0.05,"uom":"L"}]'),
    ('soft_drink_01', 'BAR', 'San Pellegrino Sparkling', 6, 'pcs', 10, 'BAR-003-SP', 110, 400, '', 0, '[]'),
    ('wine_01', 'BAR', 'Reserve Pinot Noir', 18, 'pcs', 5, 'BAR-004-PIN', 850, 1600, '', 0, '[]'),
    ('burger_classic', 'GRILL', 'Truffle Angus Burger', 24, 'pcs', 8, 'GRL-001-BGR', 580, 1850, '', 0, '[{"ingredientId":"raw_patty_01","quantity":1,"uom":"pcs"},{"ingredientId":"raw_bun_01","quantity":1,"uom":"pcs"}]'),
    ('grilled_ribs', 'GRILL', 'Smoked Bourbon Ribs', 14, 'pcs', 5, 'GRL-002-RIB', 940, 2600, '', 0, '[]'),
    ('grill_salad', 'GRILL', 'Charred Caesar Salad', 0, 'pcs', 6, 'GRL-003-SAL', 290, 950, '', 0, '[]'),
    ('steak_250g', 'RESTAURANT', 'Dry-Aged Tomahawk (250g)', 16, 'pcs', 6, 'RES-001-STK', 1450, 3800, '', 0, '[]'),
    ('pasta_bolognese', 'RESTAURANT', 'Wild Mushroom Tagliatelle', 20, 'pcs', 5, 'RES-002-PST', 490, 2200, '', 0, '[]'),
    ('dessert_01', 'RESTAURANT', 'Dark Chocolate Fondant', 25, 'pcs', 8, 'RES-003-DST', 310, 1100, '', 0, '[]');