package models

import "strings"

// Dish segment constants ordered in natural menu presentation flow so a large
// restaurant/bar catalog is easy to scan without overwhelming WhatsApp guests.
const (
	SegmentSwallow      = "Swallow"
	SegmentRicePasta    = "Rice & Pasta"
	SegmentSoup         = "Soup & Stews"
	SegmentProtein      = "Protein"
	SegmentSidesExtras  = "Sides & Extras"
	SegmentGrillBBQ     = "Grill & Platters"
	SegmentHouseSpecial = "Specials & Plates"
	SegmentSpecialDish  = "Special Dish"
	SegmentSoftDrinks   = "Soft Drinks & Non-Alcoholic"
	SegmentDrinks       = "Drinks"
	SegmentBeer         = "Beer"
	SegmentAlcoholic    = "Alcoholic Drinks"
	SegmentBarSpirits   = "Bar, Beer & Spirits"
)

// MenuSegmentOrder defines the canonical display order when presenting
// a full categorized restaurant & bar menu.
var MenuSegmentOrder = []string{
	SegmentSwallow,
	SegmentSoup,
	SegmentRicePasta,
	SegmentProtein,
	SegmentSidesExtras,
	SegmentGrillBBQ,
	SegmentSpecialDish,
	SegmentHouseSpecial,
	SegmentSoftDrinks,
	SegmentDrinks,
	SegmentBeer,
	SegmentAlcoholic,
	SegmentBarSpirits,
}

var segmentAliases = map[string]string{
	"swallow":                       SegmentSwallow,
	"soup":                          SegmentSoup,
	"stew":                          SegmentSoup,
	"stews":                         SegmentSoup,
	"soup & stews":                  SegmentSoup,
	"soup and stews":                SegmentSoup,
	"rice":                          SegmentRicePasta,
	"pasta":                         SegmentRicePasta,
	"rice & pasta":                  SegmentRicePasta,
	"rice and pasta":                SegmentRicePasta,
	"protein":                       SegmentProtein,
	"proteins":                      SegmentProtein,
	"side":                          SegmentSidesExtras,
	"sides":                         SegmentSidesExtras,
	"extras":                        SegmentSidesExtras,
	"side & extras":                 SegmentSidesExtras,
	"sides & extras":                SegmentSidesExtras,
	"sides and extras":              SegmentSidesExtras,
	"grill":                         SegmentGrillBBQ,
	"platters":                      SegmentGrillBBQ,
	"grill & platters":              SegmentGrillBBQ,
	"grill and platters":            SegmentGrillBBQ,
	"special dish":                  SegmentSpecialDish,
	"specials":                      SegmentSpecialDish,
	"specials & plates":             SegmentHouseSpecial,
	"soft drinks":                   SegmentSoftDrinks,
	"non-alcoholic":                 SegmentSoftDrinks,
	"soft drinks & non-alcoholic":   SegmentSoftDrinks,
	"soft drinks and non-alcoholic": SegmentSoftDrinks,
	"soft drinks& non-alcoholic":    SegmentSoftDrinks,
	"drinks":                        SegmentDrinks,
	"beverages":                     SegmentDrinks,
	"drinks & beverages":            SegmentDrinks,
	"beer":                          SegmentBeer,
	"beers":                         SegmentBeer,
	"stout":                         SegmentBeer,
	"alcoholic":                     SegmentAlcoholic,
	"alcoholic drinks":              SegmentAlcoholic,
	"spirits":                       SegmentAlcoholic,
	"wine":                          SegmentAlcoholic,
	"cocktails":                     SegmentAlcoholic,
	"bar, beer & spirits":           SegmentBarSpirits,
	"bar & spirits":                 SegmentBarSpirits,
}

// NormalizeMenuSegment canonicalizes an optional user-selected menu section.
// Empty inputs stay empty so auto-detection remains active.
func NormalizeMenuSegment(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.EqualFold(trimmed, "auto") || strings.EqualFold(trimmed, "auto-detect") {
		return ""
	}
	if canonical, ok := segmentAliases[strings.ToLower(trimmed)]; ok {
		return canonical
	}
	return trimmed
}

// SegmentDisplayRank returns the canonical sort position for a menu segment.
func SegmentDisplayRank(seg string) int {
	norm := NormalizeMenuSegment(seg)
	for i, s := range MenuSegmentOrder {
		if strings.EqualFold(s, norm) {
			return i
		}
	}
	return len(MenuSegmentOrder)
}

// ResolveDishSegment returns the staff-selected menu section when provided,
// otherwise falling back to automatic dish classification.
func ResolveDishSegment(name, entity, group, explicit string) string {
	if norm := NormalizeMenuSegment(explicit); norm != "" {
		return norm
	}
	return ClassifyDishSegment(name, entity, group)
}

// ClassifyDishSegment classifies every menu item into an intuitive customer-facing
// dish segment so customers receive structured segments rather than an ungrouped list.
func ClassifyDishSegment(name, entity, group string) string {
	n := strings.ToLower(strings.TrimSpace(name))
	e := strings.ToUpper(strings.TrimSpace(entity))
	g := strings.ToUpper(strings.TrimSpace(group))

	has := func(needles ...string) bool {
		for _, needle := range needles {
			if strings.Contains(n, needle) {
				return true
			}
		}
		return false
	}

	// Token-boundary check avoids false matches on short words (e.g. "moi", "egg", "ram", "gin", "rum").
	words := strings.FieldsFunc(n, func(r rune) bool {
		return !((r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'))
	})
	hasWord := func(targets ...string) bool {
		for _, w := range words {
			for _, t := range targets {
				if w == t {
					return true
				}
			}
		}
		return false
	}

	if has("eba", "garri", "semo", "semovita", "pounded yam", "poundo", "iyan",
		"amala", "fufu", "akpu", "lafun", "wheat", "oat swallow", "tuwo", "starch",
		"swallow") {
		return SegmentSwallow
	}

	if has("egusi", "vegetable", "efo", "edikang", "edikaikong", "okro", "okra", "ogbono", "apon",
		"oha", "ora", "afang", "banga", "nsala", "white soup", "fisherman",
		"pepper soup", "peppersoup", "atama", "editan", "ofe", "ewedu", "gbegiri",
		"melon", "draw soup", "ayamase", "ofada sauce", "stew", "soup") {
		return SegmentSoup
	}

	if has("jollof", "fried rice", "chinese rice", "coconut rice", "ofada",
		"white rice", "basmati", "dirty rice", "village rice", "native rice",
		"special rice", "rice", "spag", "spaghetti", "pasta", "macaroni",
		"noodles", "indomie", "stir fry", "stir-fry", "beans", "ewa", "porridge",
		"asaro", "pottage") {
		return SegmentRicePasta
	}

	if hasWord("moi") || has("moi moi", "moimoi", "moin moin", "moin-moin", "moin", "plantain", "plaintain", "dodo",
		"gizdodo", "coleslaw", "salad", "fries", "french fries", "yam fries",
		"chips", "boiled yam", "fried yam", "akara", "puff", "samosa", "spring roll",
		"small chops", "meat pie", "chicken pie", "scotch egg", "sausage roll",
		"takeaway", "take-away", "pack", "extra ", "side ", "bread") {
		return SegmentSidesExtras
	}

	if has("platter", "combo", "tomahawk", "ribeye", "t-bone", "steak", "ribs",
		"burger", "shawarma", "skewer", "bbq", "barbecue", "wings", "nkwobi",
		"isi ewu", "isiewu") {
		return SegmentGrillBBQ
	}

	if hasWord("ram", "egg") || has("beef", "goat", "lamb", "pork", "asun", "suya", "kilishi",
		"chicken", "turkey", "duck", "fish", "catfish", "croaker", "tilapia",
		"titus", "mackerel", "salmon", "hake", "stockfish", "panla", "dry fish",
		"pomo", "kpomo", "ponmo", "cow skin", "cowskin", "shaki", "tripe",
		"roundabout", "abodi", "cow leg", "bokoto", "cow foot", "liver", "gizzard",
		"intestine", "snail", "prawn", "shrimp", "lobster", "crab",
		"protein", "meat", "peppered") {
		return SegmentProtein
	}

	if has("water", "coke", "coca-cola", "coca cola", "pepsi", "7up", "seven up",
		"fanta", "sprite", "mirinda", "malt", "malta", "amstel", "fayrouz",
		"chapman", "juice", "chivita", "five alive", "hollandia", "smoothie",
		"zobo", "kunu", "milkshake", "mocktail", "soda", "tonic", "energy",
		"monster", "red bull", "predator", "fearless", "lacasera", "schweppes",
		"teem", "tea", "coffee") {
		return SegmentSoftDrinks
	}

	if hasWord("gin", "rum", "shot") || has("beer", "stout", "guinness", "heineken", "star", "gulder", "trophy",
		"hero", "life", "desperados", "budweiser", "goldberg", "smirnoff",
		"origin", "orijin", "odogwu", "bitters", "wine", "rose", "merlot",
		"cabernet", "champagne", "moet", "prosecco", "andre", "hennessy", "martell",
		"cognac", "whisky", "whiskey", "jameson", "jack daniel", "glenfiddich",
		"chivas", "vodka", "ciroc", "absolut", "gordon", "bacardi",
		"tequila", "olmeca", "baileys", "campari", "cocktail", "martini", "mojito",
		"bottle", "spirit", "shisha") || e == "BAR" || g == "BAR" {
		return SegmentBarSpirits
	}

	if e == "GRILL" || g == "GRILL" {
		return SegmentGrillBBQ
	}
	if g == "DRINKS" || g == "BEVERAGES" {
		return SegmentSoftDrinks
	}
	return SegmentHouseSpecial
}

