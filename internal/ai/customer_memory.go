package ai

import (
	"encoding/json"
	"fmt"
	"log"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

// SavedOrderSummary holds a concise, actionable summary of a customer's order
// along with the copyable items JSON array that the AI assistant can supply
// directly to create_order.
type SavedOrderSummary struct {
	OrderID    string  `json:"order_id"`
	Summary    string  `json:"summary"` // e.g. "2x Shawarma, 1x Chapman"
	Total      float64 `json:"total"`
	ItemsJSON  string  `json:"items_json"` // [{"itemID": "...", "item_id": "...", "quantity": 2}, ...]
	ItemCount  int     `json:"item_count"`
	OrderType  string  `json:"order_type"`
	TableLabel string  `json:"table_label"`
}

// SavedAddress holds a named delivery address from the customer's history.
type SavedAddress struct {
	Label       string `json:"label"` // e.g. "Home", "Office", "Home (Ipaja)"
	Name        string `json:"name"`
	Phone       string `json:"phone"`
	FullAddress string `json:"full_address"`
	Landmark    string `json:"landmark"`
	RawTable    string `json:"raw_table"` // The exact string to pass to create_order's table field
}

// CustomerProfile represents the persistent personalization memory for a WhatsApp customer.
type CustomerProfile struct {
	Phone          string            `json:"phone"`
	CustomerName   string            `json:"customer_name"`
	HomeAddress    string            `json:"home_address"`   // Complete "Delivery: Name (Phone) - Address, Landmark: ..." string
	OfficeAddress  string            `json:"office_address"` // Complete "Delivery: Name (Phone) - Address, Landmark: ..." string
	OtherAddresses []SavedAddress    `json:"other_addresses"`
	Preferences    map[string]string `json:"preferences"` // Item/Dish -> Preparation Note (e.g. "Shawarma" -> "extra spicy with no onions")
	UsualOrder     *SavedOrderSummary `json:"usual_order,omitempty"`
	LastOrder      *SavedOrderSummary `json:"last_order,omitempty"`
	FavoriteDrinks []string          `json:"favorite_drinks,omitempty"`
	FavoriteFoods  []string          `json:"favorite_foods,omitempty"`
	OrderCount     int               `json:"order_count"`
	UpdatedAt      int64             `json:"updated_at"`
}

// ResolveActiveGuestPhone identifies the customer conversation currently mid-exchange
// ONLY when unambiguous (never guesses across multiple active chats).
func ResolveActiveGuestPhone(db database.DB) string {
	return ResolveActiveConversationPhone(db)
}

// ResolveActiveGuestPhoneForOrder identifies the customer conversation using
// order clues first, refusing to guess across ambiguous concurrent chats.
func ResolveActiveGuestPhoneForOrder(db database.DB, tableHint string, reqItems []models.OrderItemRequest) string {
	return ResolveActiveConversationPhoneForOrder(db, tableHint, reqItems)
}

// GetCustomerProfile retrieves a customer's profile from the database, or generates
// it dynamically from their past order history if not yet cached or if older than 1 hour.
func GetCustomerProfile(db database.DB, phone string) *CustomerProfile {
	normPhone := normalizeAIPhone(phone)
	if db == nil || normPhone == "" {
		return &CustomerProfile{
			Phone:       normPhone,
			Preferences: make(map[string]string),
		}
	}

	var (
		name           string
		homeAddr       string
		officeAddr     string
		otherAddrsJSON string
		prefsJSON      string
		usualJSON      string
		lastJSON       string
		orderCount     int
		updatedAt      int64
	)

	err := db.RawDB().QueryRow(`
		SELECT customer_name, home_address, office_address, other_addresses_json,
		       preferences_json, usual_order_json, last_order_json, order_count, updated_at
		FROM customer_profiles
		WHERE phone = ?`, normPhone).Scan(
		&name, &homeAddr, &officeAddr, &otherAddrsJSON,
		&prefsJSON, &usualJSON, &lastJSON, &orderCount, &updatedAt,
	)

	if err == nil && updatedAt > 0 && time.Now().Unix()-updatedAt < 3600 {
		prof := &CustomerProfile{
			Phone:         normPhone,
			CustomerName:  name,
			HomeAddress:   homeAddr,
			OfficeAddress: officeAddr,
			OrderCount:    orderCount,
			UpdatedAt:     updatedAt,
			Preferences:   make(map[string]string),
		}
		if otherAddrsJSON != "" {
			_ = json.Unmarshal([]byte(otherAddrsJSON), &prof.OtherAddresses)
		}
		if prefsJSON != "" {
			var payload preferencesPayload
			if json.Unmarshal([]byte(prefsJSON), &payload) == nil && payload.Notes != nil {
				prof.Preferences = payload.Notes
				prof.FavoriteDrinks = payload.FavoriteDrinks
				prof.FavoriteFoods = payload.FavoriteFoods
			} else {
				_ = json.Unmarshal([]byte(prefsJSON), &prof.Preferences)
			}
		}
		if usualJSON != "" && usualJSON != "{}" {
			var u SavedOrderSummary
			if json.Unmarshal([]byte(usualJSON), &u) == nil && u.Summary != "" {
				prof.UsualOrder = &u
			}
		}
		if lastJSON != "" && lastJSON != "{}" {
			var l SavedOrderSummary
			if json.Unmarshal([]byte(lastJSON), &l) == nil && l.Summary != "" {
				prof.LastOrder = &l
			}
		}
		healed := false
		if clean := SanitizeDeliveryLabel(db, normPhone, prof.HomeAddress); clean != prof.HomeAddress {
			prof.HomeAddress = clean
			healed = true
		}
		if clean := SanitizeDeliveryLabel(db, normPhone, prof.OfficeAddress); clean != prof.OfficeAddress {
			prof.OfficeAddress = clean
			healed = true
		}
		for i := range prof.OtherAddresses {
			if clean := SanitizeDeliveryLabel(db, normPhone, prof.OtherAddresses[i].RawTable); clean != prof.OtherAddresses[i].RawTable {
				prof.OtherAddresses[i].RawTable = clean
				healed = true
			}
			if cleanPhone := SanitizePhoneInput(db, normPhone, prof.OtherAddresses[i].Phone); cleanPhone != prof.OtherAddresses[i].Phone {
				prof.OtherAddresses[i].Phone = cleanPhone
				healed = true
			}
		}
		if healed {
			_ = SaveCustomerProfile(db, prof)
		}
		return prof
	}

	// Cache miss or stale: rebuild from past order history
	return RefreshCustomerProfile(db, normPhone)
}

type preferencesPayload struct {
	Notes          map[string]string `json:"notes"`
	FavoriteDrinks []string          `json:"favorite_drinks,omitempty"`
	FavoriteFoods  []string          `json:"favorite_foods,omitempty"`
}

// SaveCustomerProfile persists a customer's personalization memory to the database.
func SaveCustomerProfile(db database.DB, prof *CustomerProfile) error {
	if db == nil || prof == nil || prof.Phone == "" {
		return nil
	}
	if prof.Preferences == nil {
		prof.Preferences = make(map[string]string)
	}

	otherJSON, _ := json.Marshal(prof.OtherAddresses)
	payload := preferencesPayload{
		Notes:          prof.Preferences,
		FavoriteDrinks: prof.FavoriteDrinks,
		FavoriteFoods:  prof.FavoriteFoods,
	}
	prefsJSON, _ := json.Marshal(payload)
	var usualJSON, lastJSON []byte
	if prof.UsualOrder != nil {
		usualJSON, _ = json.Marshal(prof.UsualOrder)
	} else {
		usualJSON = []byte("{}")
	}
	if prof.LastOrder != nil {
		lastJSON, _ = json.Marshal(prof.LastOrder)
	} else {
		lastJSON = []byte("{}")
	}

	prof.UpdatedAt = time.Now().Unix()

	_, err := db.RawDB().Exec(`
		INSERT INTO customer_profiles (
			phone, customer_name, home_address, office_address, other_addresses_json,
			preferences_json, usual_order_json, last_order_json, order_count, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(phone) DO UPDATE SET
			customer_name = excluded.customer_name,
			home_address = excluded.home_address,
			office_address = excluded.office_address,
			other_addresses_json = excluded.other_addresses_json,
			preferences_json = excluded.preferences_json,
			usual_order_json = excluded.usual_order_json,
			last_order_json = excluded.last_order_json,
			order_count = excluded.order_count,
			updated_at = excluded.updated_at`,
		prof.Phone, prof.CustomerName, prof.HomeAddress, prof.OfficeAddress,
		string(otherJSON), string(prefsJSON), string(usualJSON), string(lastJSON),
		prof.OrderCount, prof.UpdatedAt,
	)
	return err
}

// RefreshCustomerProfile inspects all past orders linked to this customer, compiles
// their favorite combos, preparation notes, and saved delivery addresses, and caches the result.
func RefreshCustomerProfile(db database.DB, phone string) *CustomerProfile {
	normPhone := normalizeAIPhone(phone)
	prof := &CustomerProfile{
		Phone:       normPhone,
		Preferences: make(map[string]string),
	}
	if db == nil || normPhone == "" {
		return prof
	}

	// Fetch customer name and real phone from ai_conversations if available
	convDisplayPhone := ResolveConversationDisplayPhone(db, normPhone)
	_ = db.RawDB().QueryRow(`SELECT COALESCE(customer_name, '') FROM ai_conversations WHERE phone = ?`, normPhone).Scan(&prof.CustomerName)

	phoneLike := "%" + normPhone + "%"
	last10Like := phoneLike
	if len(normPhone) > 10 {
		last10Like = "%" + normPhone[len(normPhone)-10:] + "%"
	}
	realDigits := cleanPhoneDigits(convDisplayPhone)
	realLike := phoneLike
	realLast10Like := last10Like
	if realDigits != "" {
		realLike = "%" + realDigits + "%"
		if len(realDigits) > 10 {
			realLast10Like = "%" + realDigits[len(realDigits)-10:] + "%"
		} else {
			realLast10Like = realLike
		}
	}

	rows, err := db.RawDB().Query(`
		SELECT o.order_id, COALESCE(o.order_type, ''), COALESCE(o.table_label, ''),
		       COALESCE(o.items_json, ''), COALESCE(o.total, 0), COALESCE(o.server_notes, ''),
		       COALESCE(o.status, ''), COALESCE(o.created_at, ''),
		       COALESCE((
		           SELECT COUNT(*)
		           FROM transactions t
		           WHERE t.order_id = o.order_id
		             AND t.id NOT LIKE 'ref\_%' ESCAPE '\'
		             AND COALESCE(t.total, 0) > 0
		             AND UPPER(COALESCE(t.status, 'COMPLETED')) NOT IN ('REFUNDED', 'VOID', 'CANCELLED', 'FAILED')
		             AND COALESCE(t.refunded_amount, 0) < COALESCE(t.total, 0)
		       ), 0) AS active_paid_tx_count,
		       COALESCE((
		           SELECT SUM(CASE
		               WHEN COALESCE(t.total, 0) - COALESCE(t.refunded_amount, 0) > 0 THEN COALESCE(t.total, 0) - COALESCE(t.refunded_amount, 0)
		               ELSE 0
		           END)
		           FROM transactions t
		           WHERE t.order_id = o.order_id
		             AND t.id NOT LIKE 'ref\_%' ESCAPE '\'
		             AND COALESCE(t.total, 0) > 0
		             AND UPPER(COALESCE(t.status, 'COMPLETED')) NOT IN ('REFUNDED', 'VOID', 'CANCELLED', 'FAILED')
		       ), 0) AS positive_paid_total,
		       COALESCE((
		           SELECT SUM(ABS(COALESCE(t.total, 0)))
		           FROM transactions t
		           WHERE t.order_id = o.order_id
		             AND (t.id LIKE 'ref\_%' ESCAPE '\' OR COALESCE(t.total, 0) < 0)
		       ), 0) AS refund_total
		FROM orders o
		WHERE o.order_id IN (
			SELECT order_id FROM ai_conversation_orders WHERE phone = ?
			UNION
			SELECT staged_order_id FROM ai_conversations WHERE phone = ? AND staged_order_id != ''
			UNION
			SELECT linked_order_id FROM ai_conversations WHERE phone = ? AND linked_order_id != ''
			UNION
			SELECT order_id FROM orders WHERE table_label LIKE ? OR server_notes LIKE ? OR table_label LIKE ? OR server_notes LIKE ? OR table_label LIKE ? OR server_notes LIKE ? OR table_label LIKE ? OR server_notes LIKE ?
		)
		ORDER BY o.created_at ASC`, normPhone, normPhone, normPhone, phoneLike, phoneLike, last10Like, last10Like, realLike, realLike, realLast10Like, realLast10Like)

	if err != nil {
		log.Printf("[AI-Memory] failed to query orders for %s: %v", normPhone, err)
		return prof
	}
	defer rows.Close()

	type orderRecord struct {
		orderID           string
		orderType         string
		tableLabel        string
		itemsJSON         string
		total             float64
		notes             string
		status            string
		createdAt         string
		activePaidTxCount int
		positivePaidTotal float64
		refundTotal       float64
	}

	var pastOrders []orderRecord
	comboCounts := make(map[string]int)
	comboSummaries := make(map[string]*SavedOrderSummary)

	for rows.Next() {
		var rec orderRecord
		if scanErr := rows.Scan(
			&rec.orderID, &rec.orderType, &rec.tableLabel,
			&rec.itemsJSON, &rec.total, &rec.notes, &rec.status, &rec.createdAt,
			&rec.activePaidTxCount, &rec.positivePaidTotal, &rec.refundTotal,
		); scanErr == nil {
			if isSuccessfulConversationOrder(true, rec.status, rec.orderType, rec.positivePaidTotal, rec.refundTotal, rec.activePaidTxCount) {
				pastOrders = append(pastOrders, rec)
			}
		} else {
			log.Printf("[AI-Memory] scan error for order: %v", scanErr)
		}
	}

	prof.OrderCount = len(pastOrders)
	drinkKeywords := []string{"chapman", "ipa", "beer", "heineken", "stout", "pepsi", "coke", "water", "malt", "wine", "drink", "juice", "cocktail"}
	foodKeywords := []string{"suya", "catfish", "chicken", "rice", "shawarma", "fish", "wings", "asun", "grill", "plantain", "meat"}
	drinkCounts := make(map[string]int)
	foodCounts := make(map[string]int)

	// Process each order from oldest to newest
	for _, rec := range pastOrders {
		var items []models.OrderItem
		if rec.itemsJSON != "" {
			_ = json.Unmarshal([]byte(rec.itemsJSON), &items)
		}
		if len(items) == 0 {
			continue
		}

		// 1. Learn preparation notes/preferences and track item frequencies
		for _, it := range items {
			trimmedNote := strings.TrimSpace(it.Notes)
			if trimmedNote != "" && it.Name != "" {
				prof.Preferences[it.Name] = trimmedNote
			}
			nameLower := strings.ToLower(it.Name)
			isDrink := false
			for _, kw := range drinkKeywords {
				if strings.Contains(nameLower, kw) {
					isDrink = true
					break
				}
			}
			if isDrink {
				drinkCounts[it.Name] += it.Quantity
			} else {
				for _, kw := range foodKeywords {
					if strings.Contains(nameLower, kw) {
						foodCounts[it.Name] += it.Quantity
						break
					}
				}
			}
		}

		// 2. Build order summary
		summaryParts := make([]string, 0, len(items))
		copyableItems := make([]map[string]interface{}, 0, len(items))
		comboKeyBuilder := strings.Builder{}

		for _, it := range items {
			qty := it.Quantity
			if qty <= 0 {
				qty = 1
			}
			summaryParts = append(summaryParts, fmt.Sprintf("%dx %s", qty, it.Name))
			copyableItems = append(copyableItems, map[string]interface{}{
				"itemID":   it.ItemID,
				"item_id":  it.ItemID,
				"quantity": qty,
			})
			comboKeyBuilder.WriteString(fmt.Sprintf("%s:%d|", it.ItemID, qty))
		}

		copyableJSON, _ := json.Marshal(copyableItems)
		orderSum := &SavedOrderSummary{
			OrderID:    rec.orderID,
			Summary:    strings.Join(summaryParts, ", "),
			Total:      rec.total,
			ItemsJSON:  string(copyableJSON),
			ItemCount:  len(items),
			OrderType:  rec.orderType,
			TableLabel: rec.tableLabel,
		}

		comboKey := comboKeyBuilder.String()
		comboCounts[comboKey]++
		comboSummaries[comboKey] = orderSum

		// The newest valid order becomes the LastOrder
		prof.LastOrder = orderSum

		// 3. Extract delivery address memory
		rawLabel := strings.TrimSpace(rec.tableLabel)
		if rec.orderType == "DELIVERY" || strings.HasPrefix(strings.ToLower(rawLabel), "delivery:") {
			name, pNum, addr, landmark := extractDeliveryComponents(rawLabel)
			pNum = SanitizePhoneInput(db, normPhone, pNum)
			if pNum == "" && convDisplayPhone != "" {
				pNum = convDisplayPhone
			}
			lowerAddr := strings.ToLower(addr)
			isPlaceholder := strings.Contains(lowerAddr, "saved address") || strings.Contains(lowerAddr, "address on file") || strings.Contains(lowerAddr, "saved delivery") || strings.Contains(lowerAddr, "not provided")
			if addr != "" && !isPlaceholder {
				if prof.CustomerName == "" && name != "" && !strings.Contains(strings.ToLower(name), "unknown") {
					prof.CustomerName = name
				}

				addrClass := classifyAddressType(rawLabel + " " + addr + " " + landmark)
				formattedFull := buildCanonicalDeliveryString(name, pNum, addr, landmark)

				switch addrClass {
				case "Office":
					prof.OfficeAddress = formattedFull
				case "Home":
					prof.HomeAddress = formattedFull
				default:
					if prof.HomeAddress == "" {
						prof.HomeAddress = formattedFull
					} else if prof.OfficeAddress == "" && prof.HomeAddress != formattedFull {
						prof.OfficeAddress = formattedFull
					} else if prof.HomeAddress != formattedFull && prof.OfficeAddress != formattedFull {
						// Add to OtherAddresses
						foundOther := false
						for _, oa := range prof.OtherAddresses {
							if oa.RawTable == formattedFull {
								foundOther = true
								break
							}
						}
						if !foundOther {
							prof.OtherAddresses = append(prof.OtherAddresses, SavedAddress{
								Label:       fmt.Sprintf("Address %d", len(prof.OtherAddresses)+1),
								Name:        name,
								Phone:       pNum,
								FullAddress: addr,
								Landmark:    landmark,
								RawTable:    formattedFull,
							})
						}
					}
				}
			}
		}
	}

	// Determine "The Usual" order: top recurring combo, or last order
	var topComboKey string
	maxComboCount := 0
	for k, cnt := range comboCounts {
		if cnt > maxComboCount {
			maxComboCount = cnt
			topComboKey = k
		}
	}
	if topComboKey != "" && maxComboCount >= 2 {
		prof.UsualOrder = comboSummaries[topComboKey]
	} else if prof.LastOrder != nil {
		prof.UsualOrder = prof.LastOrder
	}

	prof.FavoriteDrinks = topKeysByCount(drinkCounts, 2)
	prof.FavoriteFoods = topKeysByCount(foodCounts, 2)

	// Persist the built profile
	_ = SaveCustomerProfile(db, prof)
	if prof.CustomerName != "" {
		_, _ = db.RawDB().Exec(`
			UPDATE ai_conversations
			SET customer_name = ?
			WHERE phone = ? AND (customer_name = '' OR customer_name = phone OR customer_name LIKE '+%')`,
			prof.CustomerName, normPhone)
	}
	return prof
}

func topKeysByCount(counts map[string]int, limit int) []string {
	type kv struct {
		key   string
		count int
	}
	var list []kv
	for k, v := range counts {
		list = append(list, kv{key: k, count: v})
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].count > list[j].count
	})
	var out []string
	for i := 0; i < len(list) && i < limit; i++ {
		out = append(out, list[i].key)
	}
	return out
}

// DetectComplementaryPairingSuggestion generates a smart pairing suggestion
// based on what the customer is ordering and their known favorite drinks or popular items.
func DetectComplementaryPairingSuggestion(prof *CustomerProfile, text string) string {
	lower := strings.ToLower(text)
	if strings.TrimSpace(lower) == "" {
		return ""
	}

	// Food and drink keyword checks
	grillFishKeywords := []string{"catfish", "grilled", "croaker", "fish", "suya", "asun", "grill", "wings", "pepper soup", "peppered"}
	generalFoodKeywords := []string{"rice", "jollof", "fried rice", "chicken", "shawarma", "plantain", "burger", "pasta", "spaghetti", "meat"}
	drinkKeywords := []string{"chapman", "ipa", "beer", "heineken", "stout", "pepsi", "coke", "water", "malt", "wine", "drink", "juice", "cocktail"}

	hasGrillOrFish := false
	for _, kw := range grillFishKeywords {
		if strings.Contains(lower, kw) {
			hasGrillOrFish = true
			break
		}
	}
	hasGeneralFood := false
	for _, kw := range generalFoodKeywords {
		if strings.Contains(lower, kw) {
			hasGeneralFood = true
			break
		}
	}
	hasFood := hasGrillOrFish || hasGeneralFood

	hasDrink := false
	for _, kw := range drinkKeywords {
		if strings.Contains(lower, kw) {
			hasDrink = true
			break
		}
	}

	// If customer is ordering food WITHOUT a drink
	if hasFood && !hasDrink {
		var favoriteDrink string
		if prof != nil && len(prof.FavoriteDrinks) > 0 {
			favoriteDrink = strings.Join(prof.FavoriteDrinks, " or ")
		}

		if hasGrillOrFish {
			if favoriteDrink != "" {
				return fmt.Sprintf(
					"[SMART COMPLEMENTARY PAIRING SUGGESTION]: Customer is ordering grill/fish (%s) without a drink. They usually enjoy %s. Suggestion to weave naturally into your reply: \"Excellent choice! You usually enjoy a chilled %s with your grill — should I add one for you?\"",
					extractMentionedKeyword(lower, grillFishKeywords), favoriteDrink, favoriteDrink,
				)
			}
			return "[SMART COMPLEMENTARY PAIRING SUGGESTION]: Customer is ordering grill/fish without a drink. Suggestion to weave naturally into your reply: \"Excellent choice! That pairs wonderfully with a chilled Chapman or Craft IPA — should I add one for you?\""
		}

		// General food
		if favoriteDrink != "" {
			return fmt.Sprintf(
				"[SMART COMPLEMENTARY PAIRING SUGGESTION]: Customer is ordering a meal without a drink. They enjoy %s. Suggestion: \"Since you enjoy %s with your meals, should I add a chilled %s for you?\"",
				favoriteDrink, favoriteDrink, favoriteDrink,
			)
		}
		return "[SMART COMPLEMENTARY PAIRING SUGGESTION]: Customer is ordering a meal without a drink. Suggestion: \"Would you like a chilled Chapman or cold drink to go with your meal?\""
	}

	// If customer is ordering drinks WITHOUT food
	if hasDrink && !hasFood {
		if prof != nil && len(prof.FavoriteFoods) > 0 {
			favFood := prof.FavoriteFoods[0]
			return fmt.Sprintf(
				"[SMART COMPLEMENTARY PAIRING SUGGESTION]: Customer is ordering drinks without food. They love %s from past visits. Suggestion: \"Since you love %s, would you like a portion of %s to enjoy with your drinks?\"",
				favFood, favFood, favFood,
			)
		}
		return "[SMART COMPLEMENTARY PAIRING SUGGESTION]: Customer is ordering drinks without food. Suggestion: \"Would you like some spicy Suya or Peppered Wings to enjoy with your drinks?\""
	}

	return ""
}

func extractMentionedKeyword(text string, keywords []string) string {
	for _, kw := range keywords {
		if strings.Contains(text, kw) {
			words := strings.Fields(kw)
			for i, w := range words {
				words[i] = strings.ToUpper(w[:1]) + strings.ToLower(w[1:])
			}
			return strings.Join(words, " ")
		}
	}
	return "Grill"
}

// updateDeliveryRecipientName updates the recipient name in a delivery address string while preserving
// the phone, address, and landmark.
func updateDeliveryRecipientName(rawAddress, newName string) string {
	if strings.TrimSpace(rawAddress) == "" || strings.TrimSpace(newName) == "" {
		return rawAddress
	}
	_, phone, address, landmark := extractDeliveryComponents(rawAddress)
	if address == "" {
		return rawAddress
	}
	return buildCanonicalDeliveryString(newName, phone, address, landmark)
}

var nameChangeRegexes = []*regexp.Regexp{
	regexp.MustCompile(`(?i)(?:please\s+)?(?:change|update)\s+(?:my\s+)?name\s+to\s+([A-Za-z\s'-]{2,35})`),
	regexp.MustCompile(`(?i)my\s+(?:new\s+)?name\s+(?:is\s+now|has\s+changed\s+to|is\s+changed\s+to)\s+([A-Za-z\s'-]{2,35})`),
	regexp.MustCompile(`(?i)(?:please\s+|you\s+can\s+)?call\s+me\s+([A-Za-z\s'-]{2,35})`),
	regexp.MustCompile(`(?i)(?:^|\b)(?:my\s+)?name\s+is\s+([A-Za-z\s'-]{2,35})`),
	regexp.MustCompile(`(?i)^(?:hello\s+|hi\s+|hey\s+)?(?:i\s+am|i'm)\s+([A-Za-z\s'-]{2,35})(?:$|[,\.\!\?])`),
	regexp.MustCompile(`(?i)(?:^|\b)name\s*:\s*([A-Za-z\s'-]{2,35})`),
}

func parseNameCandidate(raw string) string {
	cleaned := strings.TrimSpace(raw)
	cleaned = strings.Trim(cleaned, " \t\r\n.,!?;:\"'`")
	reTrailing := regexp.MustCompile(`(?i)\s+(?:please|pls|thanks|thank\s+you|now|today|sir|ma)$`)
	cleaned = reTrailing.ReplaceAllString(cleaned, "")
	cleaned = strings.TrimSpace(cleaned)

	if len(cleaned) < 2 || len(cleaned) > 35 {
		return ""
	}
	reValidName := regexp.MustCompile(`^[A-Za-z]+(?:['\s-][A-Za-z]+)*$`)
	if !reValidName.MatchString(cleaned) {
		return ""
	}

	lower := strings.ToLower(cleaned)
	blacklist := map[string]bool{
		"hungry": true, "ready": true, "here": true, "there": true, "coming": true,
		"ordering": true, "eating": true, "drinking": true, "paying": true, "interested": true,
		"asking": true, "sorry": true, "fine": true, "okay": true, "good": true, "bad": true,
		"done": true, "finished": true, "available": true, "looking": true, "leaving": true,
		"outside": true, "inside": true, "now": true, "please": true, "thanks": true,
		"thank you": true, "customer": true, "guest": true, "delivery": true, "dine in": true,
		"takeaway": true, "order": true, "food": true, "drink": true, "table": true, "bill": true,
		"menu": true, "receipt": true, "shawarma": true, "rice": true, "chicken": true,
		"pepsi": true, "coke": true, "water": true, "beer": true, "suya": true,
		"restaurant": true, "bar": true, "staff": true, "manager": true,
	}
	if blacklist[lower] {
		return ""
	}

	words := strings.Fields(cleaned)
	if len(words) == 0 || len(words) > 3 {
		return ""
	}
	for _, w := range words {
		lw := strings.ToLower(w)
		if blacklist[lw] || strings.HasSuffix(lw, "ing") || strings.HasSuffix(lw, "ed") {
			return ""
		}
	}

	for i, w := range words {
		if len(w) > 0 {
			words[i] = strings.ToUpper(w[:1]) + strings.ToLower(w[1:])
		}
	}
	return strings.Join(words, " ")
}

// DetectAndProcessNameChange checks if an incoming message is asking to change or update
// the customer's name, or introducing their name.
func DetectAndProcessNameChange(db database.DB, phone, text string) (newName string, changed bool, instruction string) {
	normPhone := normalizeAIPhone(phone)
	if db == nil || normPhone == "" || strings.TrimSpace(text) == "" {
		return "", false, ""
	}

	var foundName string
	for _, re := range nameChangeRegexes {
		if m := re.FindStringSubmatch(text); len(m) > 1 {
			cand := parseNameCandidate(m[1])
			if cand != "" {
				foundName = cand
				break
			}
		}
	}

	if foundName == "" {
		return "", false, ""
	}

	// 1. Update ai_conversations table
	_, _ = db.RawDB().Exec(`
		UPDATE ai_conversations
		SET customer_name = ?,
		    updated_at = unixepoch()
		WHERE phone = ?`, foundName, normPhone)

	// 2. Update customer_profiles table and any saved delivery addresses
	prof := GetCustomerProfile(db, normPhone)
	if prof != nil {
		oldName := prof.CustomerName
		prof.CustomerName = foundName

		if prof.HomeAddress != "" {
			prof.HomeAddress = updateDeliveryRecipientName(prof.HomeAddress, foundName)
		}
		if prof.OfficeAddress != "" {
			prof.OfficeAddress = updateDeliveryRecipientName(prof.OfficeAddress, foundName)
		}
		for i := range prof.OtherAddresses {
			prof.OtherAddresses[i].Name = foundName
			prof.OtherAddresses[i].RawTable = updateDeliveryRecipientName(prof.OtherAddresses[i].RawTable, foundName)
		}
		_ = SaveCustomerProfile(db, prof)
		log.Printf("[AI-Memory] customer %s updated name from %q to %q", normPhone, oldName, foundName)
	}

	// 3. If there is an active staged delivery order, update recipient name in table_label too
	var stagedID, tblLabel string
	_ = db.RawDB().QueryRow(`SELECT staged_order_id FROM ai_conversations WHERE phone = ?`, normPhone).Scan(&stagedID)
	if stagedID != "" {
		_ = db.RawDB().QueryRow(`SELECT table_label FROM orders WHERE order_id = ?`, stagedID).Scan(&tblLabel)
		if tblLabel != "" && strings.HasPrefix(strings.ToLower(tblLabel), "delivery:") {
			updatedTbl := updateDeliveryRecipientName(tblLabel, foundName)
			_, _ = db.RawDB().Exec(`UPDATE orders SET table_label = ? WHERE order_id = ?`, updatedTbl, stagedID)
		}
	}

	instruction = fmt.Sprintf(
		"[CUSTOMER NAME UPDATED]: The customer has updated their name to \"%s\". Confirm this update warmly and address them as %s in your reply.",
		foundName, foundName,
	)

	return foundName, true, instruction
}

// extractDeliveryComponents parses delivery table label fields:
// "Delivery: Success (08071637484) - 2, Iya Road, off Oshin Bus Stop, Ipaja, Lagos, Landmark: Gate irons"
func extractDeliveryComponents(rawLabel string) (name, phone, address, landmark string) {
	s := strings.TrimSpace(rawLabel)
	if strings.HasPrefix(strings.ToLower(s), "delivery:") {
		s = strings.TrimSpace(s[len("delivery:"):])
	}

	// Landmark extraction
	if idx := strings.Index(strings.ToLower(s), "landmark:"); idx >= 0 {
		landmark = strings.TrimSpace(s[idx+len("landmark:"):])
		s = strings.TrimSpace(s[:idx])
		s = strings.TrimRight(s, " ,;-|")
	}

	// Check for "<Name> (<Phone>) - <Address>" format
	if idx := strings.Index(s, " - "); idx > 0 {
		head := strings.TrimSpace(s[:idx])
		address = strings.TrimSpace(s[idx+3:])

		// Parse name and phone from head
		if pStart := strings.Index(head, "("); pStart >= 0 {
			if pEnd := strings.Index(head[pStart:], ")"); pEnd > 0 {
				phone = strings.TrimSpace(head[pStart+1 : pStart+pEnd])
				name = strings.TrimSpace(head[:pStart])
			}
		} else {
			name = head
		}
	} else {
		address = s
	}

	name = strings.Trim(name, " \t:-,;.|/")
	phone = strings.Trim(phone, " \t:-,;.|/")
	address = strings.Trim(address, " \t:-,;.|/")
	landmark = strings.Trim(landmark, " \t:-,;.|/")
	return
}

func classifyAddressType(text string) string {
	lower := strings.ToLower(text)
	officeKeywords := []string{"office", "work", "firm", "suite", "plaza", "hq", "tower", "floor", "building", "crescent", "complex"}
	for _, kw := range officeKeywords {
		if strings.Contains(lower, kw) {
			return "Office"
		}
	}
	homeKeywords := []string{"home", "house", "residence", "flat", "estate", "close", "apt", "apartment"}
	for _, kw := range homeKeywords {
		if strings.Contains(lower, kw) {
			return "Home"
		}
	}
	return ""
}

func buildCanonicalDeliveryString(name, phone, address, landmark string) string {
	var b strings.Builder
	b.WriteString("Delivery: ")
	if name != "" && phone != "" {
		b.WriteString(fmt.Sprintf("%s (%s) - ", name, phone))
	} else if name != "" {
		b.WriteString(fmt.Sprintf("%s - ", name))
	} else if phone != "" {
		b.WriteString(fmt.Sprintf("(%s) - ", phone))
	}
	b.WriteString(address)
	if landmark != "" && !strings.Contains(strings.ToLower(address), strings.ToLower(landmark)) {
		b.WriteString(", Landmark: " + landmark)
	}
	return b.String()
}

// ResolveCustomerSavedAddress resolves shorthand address requests like "Home", "Office",
// "deliver to office", "home address" into the customer's full canonical delivery string.
func ResolveCustomerSavedAddress(db database.DB, phone, query string) (string, bool) {
	norm := strings.ToLower(strings.TrimSpace(query))
	if norm == "" {
		return "", false
	}

	prof := GetCustomerProfile(db, phone)
	if prof == nil {
		return "", false
	}

	isOffice := strings.Contains(norm, "office") || strings.Contains(norm, "work")
	isHome := strings.Contains(norm, "home") || strings.Contains(norm, "house")

	sanitizeAddr := func(raw string) (string, bool) {
		clean := strings.TrimSpace(SanitizeDeliveryLabel(db, phone, raw))
		return clean, clean != ""
	}

	if isOffice && prof.OfficeAddress != "" {
		return sanitizeAddr(prof.OfficeAddress)
	}
	if isHome && prof.HomeAddress != "" {
		return sanitizeAddr(prof.HomeAddress)
	}

	// Generic delivery or saved address queries (e.g. "delivery", "deliver", "saved address", "my address", "default")
	isGenericDelivery := norm == "delivery" || norm == "deliver" || norm == "delivery:" ||
		(strings.HasPrefix(norm, "delivery:") && len(norm) < 30) ||
		strings.Contains(norm, "saved address") || strings.Contains(norm, "my address") ||
		strings.Contains(norm, "usual address") || norm == "default" || norm == "same address"

	if isGenericDelivery {
		if prof.HomeAddress != "" {
			return sanitizeAddr(prof.HomeAddress)
		}
		if prof.OfficeAddress != "" {
			return sanitizeAddr(prof.OfficeAddress)
		}
		if len(prof.OtherAddresses) > 0 {
			return sanitizeAddr(prof.OtherAddresses[0].RawTable)
		}
	}

	// Exact match check on other addresses
	for _, addr := range prof.OtherAddresses {
		if strings.EqualFold(norm, addr.Label) || strings.Contains(norm, strings.ToLower(addr.Label)) {
			return sanitizeAddr(addr.RawTable)
		}
	}

	// Fallback: If they just said "home" and office is set, or if they have only one saved address
	if isHome && prof.OfficeAddress == "" && prof.HomeAddress != "" {
		return sanitizeAddr(prof.HomeAddress)
	}
	if isOffice && prof.HomeAddress == "" && prof.OfficeAddress != "" {
		return sanitizeAddr(prof.OfficeAddress)
	}

	return "", false
}

// DetectBillSplitRequest checks if the customer's message is asking to split a bill,
// and extracts the number of people and computes the split amount.
// Examples:
// - "We are 4 people at Table 1, split the bill for us."
// - "split bill by 3"
// - "split the bill for 4 people"
// - "how much per person for 4 of us"
func DetectBillSplitRequest(text string, orderTotal float64) (people int, perPerson float64, found bool) {
	lower := strings.ToLower(text)

	// Check for bill splitting trigger words
	isSplitQuery := strings.Contains(lower, "split") ||
		strings.Contains(lower, "divide") ||
		strings.Contains(lower, "per person") ||
		strings.Contains(lower, "each person") ||
		strings.Contains(lower, "share the bill") ||
		strings.Contains(lower, "share the tab")

	if !isSplitQuery {
		return 0, 0, false
	}

	// Parse number of people
	numPeople := extractPeopleCount(lower)
	if numPeople <= 1 {
		// If they just said "split the bill" without a number, default to 2
		if strings.Contains(lower, "split the bill") || strings.Contains(lower, "split bill") {
			numPeople = 2
		} else {
			return 0, 0, false
		}
	}

	if orderTotal > 0 {
		perPerson = math.Round((orderTotal/float64(numPeople))*100) / 100
	}

	return numPeople, perPerson, true
}

var wordNumberMap = map[string]int{
	"two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
	"seven": 7, "eight": 8, "nine": 9, "ten": 10,
	"eleven": 11, "twelve": 12,
}

func extractPeopleCount(text string) int {
	// 1. Look for word numbers: "four people", "three of us", "by two", "4 ways"
	for word, val := range wordNumberMap {
		patterns := []string{
			word + " people", word + " persons", word + " guests",
			word + " of us", "by " + word, "into " + word, "for " + word,
			word + " ways", "between " + word, "among " + word,
		}
		for _, pat := range patterns {
			if strings.Contains(text, pat) {
				return val
			}
		}
	}

	// 2. Look for digit numbers: "4 people", "3 of us", "by 4", "split into 5"
	re := regexp.MustCompile(`(?:^|\s)(\d+)\s*(?:people|persons|guests|of us|ways)?`)
	matches := re.FindAllStringSubmatch(text, -1)
	for _, m := range matches {
		if len(m) > 1 {
			if n, err := strconv.Atoi(m[1]); err == nil && n >= 2 && n <= 50 {
				return n
			}
		}
	}

	// 3. Fallback regex for "split by (\d+)" or "split (\d+)"
	reSplit := regexp.MustCompile(`split\s+(?:the\s+bill\s+)?(?:by|for|into|between)?\s*(\d+)`)
	if m := reSplit.FindStringSubmatch(text); len(m) > 1 {
		if n, err := strconv.Atoi(m[1]); err == nil && n >= 2 && n <= 50 {
			return n
		}
	}

	return 0
}

// DetectTableInText extracts references to table numbers like "table 1", "table 02", "tbl_01".
func DetectTableInText(text string) (string, bool) {
	re := regexp.MustCompile(`(?i)(?:table|tbl|tab)\s*#?\s*([0-9a-zA-Z]+)`)
	m := re.FindStringSubmatch(text)
	if len(m) > 1 {
		raw := strings.TrimSpace(m[1])
		if num, err := strconv.Atoi(raw); err == nil {
			return fmt.Sprintf("tbl_%02d", num), true
		}
		return raw, true
	}
	return "", false
}

// FindActiveOrderForTable looks up the open/pending/staged order on a physical table.
func FindActiveOrderForTable(db database.DB, tableIDOrLabel string) (*models.MasterOrder, error) {
	if db == nil || strings.TrimSpace(tableIDOrLabel) == "" {
		return nil, fmt.Errorf("empty table")
	}

	clean := strings.TrimSpace(tableIDOrLabel)
	var tblNum int
	var normalizedTblID string
	if n, err := strconv.Atoi(clean); err == nil {
		tblNum = n
		normalizedTblID = fmt.Sprintf("tbl_%02d", tblNum)
	} else if strings.HasPrefix(strings.ToLower(clean), "tbl_") {
		normalizedTblID = clean
	} else {
		normalizedTblID = clean
	}

	var orderID string
	err := db.RawDB().QueryRow(`
		SELECT order_id
		FROM orders
		WHERE (table_id = ? OR table_id = ? OR LOWER(table_label) LIKE ?)
		  AND status IN ('PENDING', 'PROCESSING', 'AI_STAGED')
		ORDER BY created_at DESC
		LIMIT 1`, normalizedTblID, clean, "%"+strings.ToLower(clean)+"%").Scan(&orderID)

	if err != nil || orderID == "" {
		return nil, err
	}

	return db.GetOrder(orderID)
}

type memoryBankDetails struct {
	BankName      string
	AccountName   string
	AccountNumber string
}

func getBankDetailsForWorkspace(db database.DB, workspaceID string) memoryBankDetails {
	var out memoryBankDetails
	if db == nil {
		return out
	}
	if workspaceID == "" {
		workspaceID = string(models.WorkspaceRestaurant)
	}
	settings, err := db.GetSettingsScoped(workspaceID)
	if err != nil {
		return out
	}
	asStr := func(v interface{}) string {
		if v == nil {
			return ""
		}
		if s, ok := v.(string); ok {
			return strings.TrimSpace(s)
		}
		return strings.TrimSpace(fmt.Sprintf("%v", v))
	}
	out.BankName = asStr(settings["bank_name"])
	out.AccountName = asStr(settings["account_name"])
	out.AccountNumber = asStr(settings["account_number"])
	if blob, ok := settings["settingsByWorkspace"].(map[string]interface{}); ok {
		if wsBlob, ok := blob[workspaceID].(map[string]interface{}); ok {
			if details, ok := wsBlob["bankDetails"].(map[string]interface{}); ok {
				if out.BankName == "" {
					out.BankName = asStr(details["bankName"])
				}
				if out.AccountName == "" {
					out.AccountName = asStr(details["accountName"])
				}
				if out.AccountNumber == "" {
					out.AccountNumber = asStr(details["accountNumber"])
				}
			}
		}
	}
	return out
}

// FormatPersonalizationContext builds the live memory and smart assistant context
// string to be included in [LIVE SYSTEM CONTEXT].
func FormatPersonalizationContext(db database.DB, phone string, incomingText string, activeOrder *models.MasterOrder) string {
	normPhone := normalizeAIPhone(phone)
	if db == nil || normPhone == "" {
		return ""
	}

	prof := GetCustomerProfile(db, normPhone)
	var sections []string

	// Helper to extract a friendly summary of an address
	summarizeAddress := func(home, office string) string {
		addr := home
		if addr == "" {
			addr = office
		}
		if addr == "" {
			return "their saved address"
		}
		_, _, street, landmark := extractDeliveryComponents(addr)
		if street != "" && landmark != "" {
			return fmt.Sprintf("%s (Landmark: %s)", street, landmark)
		}
		if street != "" {
			return street
		}
		return addr
	}

	// 0. Customer Profile & Recognition Memory
	canonicalSavedAddr := ""
	if prof != nil {
		canonicalSavedAddr = strings.TrimSpace(prof.HomeAddress)
		if canonicalSavedAddr == "" {
			canonicalSavedAddr = strings.TrimSpace(prof.OfficeAddress)
		}
		if canonicalSavedAddr == "" && len(prof.OtherAddresses) > 0 {
			canonicalSavedAddr = strings.TrimSpace(prof.OtherAddresses[0].RawTable)
		}
	}
	isReturning := prof != nil && (prof.OrderCount > 0 || prof.UsualOrder != nil || prof.LastOrder != nil)
	hasSavedAddr := canonicalSavedAddr != ""

	var profileLines []string
	displayPhone := ResolveConversationDisplayPhone(db, normPhone)
	hasKnownPhone := displayPhone != ""
	if prof != nil {
		prof.HomeAddress = SanitizeDeliveryLabel(db, normPhone, prof.HomeAddress)
		prof.OfficeAddress = SanitizeDeliveryLabel(db, normPhone, prof.OfficeAddress)
		canonicalSavedAddr = SanitizeDeliveryLabel(db, normPhone, canonicalSavedAddr)
		if !hasKnownPhone && canonicalSavedAddr != "" {
			_, savedPhone, _, _ := extractDeliveryComponents(canonicalSavedAddr)
			hasKnownPhone = SanitizePhoneInput(db, normPhone, savedPhone) != ""
		}
		if prof.CustomerName != "" {
			profileLines = append(profileLines, fmt.Sprintf("- Name: %s", prof.CustomerName))
		}
		if prof.Phone != "" || hasKnownPhone {
			profileLines = append(profileLines, formatCustomerPhonePromptLine(db, normPhone))
		}
		if prof.HomeAddress != "" {
			profileLines = append(profileLines, fmt.Sprintf("- Saved Home Address: %s", prof.HomeAddress))
		}
		if prof.OfficeAddress != "" {
			profileLines = append(profileLines, fmt.Sprintf("- Saved Office Address: %s", prof.OfficeAddress))
		}
		if prof.OrderCount > 0 {
			profileLines = append(profileLines, fmt.Sprintf("- Past Orders: %d orders completed", prof.OrderCount))
		} else {
			profileLines = append(profileLines, "- Past Orders: 0 (first-time chatting customer)")
		}
		if len(prof.FavoriteFoods) > 0 {
			profileLines = append(profileLines, fmt.Sprintf("- Favorite Foods: %s", strings.Join(prof.FavoriteFoods, ", ")))
		}
		if len(prof.FavoriteDrinks) > 0 {
			profileLines = append(profileLines, fmt.Sprintf("- Favorite Drinks: %s", strings.Join(prof.FavoriteDrinks, ", ")))
		}
	} else {
		profileLines = append(profileLines, "- Past Orders: 0 (first-time chatting customer)")
	}

	var instructionLines []string
	customerName := ""
	if prof != nil {
		customerName = strings.TrimSpace(prof.CustomerName)
	}

	if isReturning {
		if customerName != "" {
			instructionLines = append(instructionLines,
				fmt.Sprintf("1. GREET AND ADDRESS BY NAME: Warmly greet this returning customer by name (\"Welcome back, %s!\" or \"Hello %s!\"). Always address them by their name (%s).", customerName, customerName, customerName),
			)
			if hasKnownPhone {
				instructionLines = append(instructionLines,
					fmt.Sprintf("2. DO NOT ASK FOR DETAILS ALREADY ON FILE: Since their name (%s) and contact details are already known on file, NEVER ask them \"What is your name?\" or \"What is your phone number?\" unless they ask to update them.", customerName),
				)
			} else {
				instructionLines = append(instructionLines,
					fmt.Sprintf("2. DO NOT ASK FOR THEIR NAME: Since their name (%s) is already known on file, NEVER ask them \"What is your name?\". Because WhatsApp hides their phone number on this chat, ask for their active delivery phone number ONLY if placing a delivery order and they haven't shared one yet — never invent or pass internal chat IDs as a phone number.", customerName),
				)
			}
		} else {
			instructionLines = append(instructionLines,
				"1. GREET RETURNING GUEST: Warmly welcome them back as a returning guest. If they share their name (e.g. \"My name is Roy\" or \"Call me Roy\"), remember it and address them by name.",
			)
		}
		instructionLines = append(instructionLines,
			fmt.Sprintf("%d. NAME CHANGE: If the customer asks to change or update their name (e.g. \"My name is ...\", \"Call me ...\", \"Change my name to ...\"), warmly acknowledge the change and address them by their new name.", len(instructionLines)+1),
			fmt.Sprintf("%d. ORDER HISTORY & 'THE USUAL': You recall what they previously ordered and what they like (e.g., drinks they love, spice/prep notes). You can say 'The usual?' like a helpful waiter!", len(instructionLines)+1),
		)
	} else {
		if customerName != "" {
			instructionLines = append(instructionLines,
				fmt.Sprintf("1. FIRST-TIME CUSTOMER GREETING (NEVER SAY 'WELCOME BACK'): This guest has 0 completed orders with us. NEVER say \"Welcome back\" or \"The usual?\". Greet them warmly for the first time today (e.g. \"Hello %s, welcome to UJ Kitchen and Bar today!\"), and briefly offer clear service options they can pick from: Dine-in (table service), Pickup / Takeaway, Delivery, or browsing the menu.", customerName),
			)
		} else {
			instructionLines = append(instructionLines,
				"1. FIRST-TIME CUSTOMER GREETING (NEVER SAY 'WELCOME BACK'): This guest has 0 completed orders with us. NEVER say \"Welcome back\" or \"The usual?\". Greet them warmly for the first time today (e.g. \"Welcome to UJ Kitchen and Bar today!\"), and briefly offer clear service options they can pick from: Dine-in (table service), Pickup / Takeaway, Delivery, or browsing the menu.",
			)
		}
		instructionLines = append(instructionLines,
			"2. NAME CAPTURE: If the customer shares their name (e.g. \"My name is Roy\"), remember it and address them warmly by name.",
		)
	}

	if hasSavedAddr {
		instructionLines = append(instructionLines,
			fmt.Sprintf("%d. READ OUT SAVED DELIVERY ADDRESS (NEVER CONCEAL): For delivery orders, NEVER conceal the saved address and NEVER say \"delivered to your saved address\" or \"I don't have the saved address details\". You MUST READ OUT the complete saved address to the customer (e.g. \"Shall we deliver to your saved address: %s?\") so they can confirm it or provide a new one.", len(instructionLines)+1, summarizeAddress(prof.HomeAddress, prof.OfficeAddress)),
			fmt.Sprintf("%d. CREATE_ORDER TABLE PARAMETER: When placing a delivery order with create_order, the table parameter MUST carry the FULL delivery string (%q), NEVER 'saved delivery address on file' or any placeholder. The delivery rider and kitchen must have the actual address!", len(instructionLines)+1, canonicalSavedAddr),
		)
	} else {
		instructionLines = append(instructionLines,
			fmt.Sprintf("%d. NO SAVED DELIVERY ADDRESS ON FILE: This customer does NOT have any saved delivery address in their profile. NEVER mention a 'saved address' or imply an address is stored on file. If they choose Delivery, politely ask for their full name (if not known), active delivery phone number, full delivery street/house address, and nearest landmark.", len(instructionLines)+1),
		)
	}

	sections = append(sections, fmt.Sprintf(
		"Customer Profile & Memory Recognition:\n%s\n\nInstructions for Addressing & Ordering:\n%s",
		strings.Join(profileLines, "\n"),
		strings.Join(instructionLines, "\n"),
	))

	// 1. Known Preparation Preferences Memory
	if prof != nil && len(prof.Preferences) > 0 {
		var prefList []string
		for item, note := range prof.Preferences {
			prefList = append(prefList, fmt.Sprintf("%s -> %q", item, note))
		}
		firstNote := prefList[0]
		sections = append(sections, fmt.Sprintf(
			"Customer Preparation Preferences Memory:\n- %s\nInstruction: When the customer orders any of these items, warmly offer to prepare it with their saved preference (e.g. \"Shall I make it %s, just like you prefer?\") and attach their preparation notes.",
			strings.Join(prefList, "\n- "),
			firstNote,
		))
	}

	// 2. One-Word Instant Reorder Keywords ("The usual" / "Same thing" / "Repeat last")
	if prof != nil {
		var reorderLines []string
		if prof.UsualOrder != nil && prof.UsualOrder.Summary != "" {
			reorderLines = append(reorderLines, fmt.Sprintf(
				"- \"The Usual\" / \"Same thing\": %s (Total: ₦%s). TO REORDER array: %s",
				prof.UsualOrder.Summary, formatNaira(prof.UsualOrder.Total), prof.UsualOrder.ItemsJSON,
			))
		}
		if prof.LastOrder != nil && prof.LastOrder.Summary != "" &&
			(prof.UsualOrder == nil || prof.LastOrder.OrderID != prof.UsualOrder.OrderID) {
			reorderLines = append(reorderLines, fmt.Sprintf(
				"- \"Repeat Last\" (#%s): %s (Total: ₦%s). TO REORDER array: %s",
				prof.LastOrder.OrderID, prof.LastOrder.Summary, formatNaira(prof.LastOrder.Total), prof.LastOrder.ItemsJSON,
			))
		}
		if len(reorderLines) > 0 {
			sections = append(sections, fmt.Sprintf(
				"One-Word Instant Reorder Shortcuts:\n%s\nInstruction: If the customer sends \"the usual\", \"same thing\", or \"repeat last\", immediately quote the items and total, and ask for their confirmation before calling create_order.",
				strings.Join(reorderLines, "\n"),
			))
		}
	}

	// 3. Multi-Address Book ("Home" vs. "Office")
	if prof != nil && (prof.HomeAddress != "" || prof.OfficeAddress != "" || len(prof.OtherAddresses) > 0) {
		var addrLines []string
		if prof.HomeAddress != "" {
			addrLines = append(addrLines, "- Home: "+prof.HomeAddress)
		}
		if prof.OfficeAddress != "" {
			addrLines = append(addrLines, "- Office: "+prof.OfficeAddress)
		}
		for _, oa := range prof.OtherAddresses {
			cleanRaw := SanitizeDeliveryLabel(db, normPhone, oa.RawTable)
			if cleanRaw != "" {
				addrLines = append(addrLines, fmt.Sprintf("- %s: %s", oa.Label, cleanRaw))
			}
		}
		sections = append(sections, fmt.Sprintf(
			"Customer Saved Delivery Address Book:\n%s\nInstruction: If the customer says \"Home\" or \"Office\" (or asks for delivery to Home or Office), use that exact saved delivery address for create_order immediately without making them retype it. When greeting a returning delivery customer, you may ask: \"Are we delivering to Home or Office today?\"",
			strings.Join(addrLines, "\n"),
		))
	}

	// 4. Instant Bill Splitter for Table Groups
	activeTotal := 0.0
	tableName := ""
	if activeOrder != nil {
		activeTotal = activeOrder.Total
		tableName = activeOrder.TableLabel
		if tableName == "" {
			tableName = activeOrder.TableID
		}
	}

	// If customer specified a table in their text (e.g. "at Table 1"), check that table too
	if tblRef, foundTbl := DetectTableInText(incomingText); foundTbl {
		if tblOrd, err := FindActiveOrderForTable(db, tblRef); err == nil && tblOrd != nil {
			activeTotal = tblOrd.Total
			tableName = tblOrd.TableLabel
			if tableName == "" {
				tableName = tblRef
			}
		}
	}

	if people, perPerson, isSplit := DetectBillSplitRequest(incomingText, activeTotal); isSplit {
		pDetails := getBankDetailsForWorkspace(db, "WHATSAPP")
		if strings.TrimSpace(pDetails.AccountNumber) == "" {
			if activeOrder != nil && activeOrder.WorkspaceID != "" {
				pDetails = getBankDetailsForWorkspace(db, string(activeOrder.WorkspaceID))
			} else {
				pDetails = getBankDetailsForWorkspace(db, string(models.WorkspaceRestaurant))
			}
		}

		transferInfo := ""
		if pDetails.AccountNumber != "" && pDetails.BankName != "" {
			transferInfo = fmt.Sprintf("Bank: %s | Account: %s (%s)", pDetails.BankName, pDetails.AccountNumber, pDetails.AccountName)
		}

		if activeTotal > 0 {
			sections = append(sections, fmt.Sprintf(
				"[BILL SPLIT CALCULATION: Active Bill Total = ₦%s for %s. For %d people, the split is exactly ₦%s per person. %s Tell the customer the total bill is ₦%s, which comes to ₦%s per person for %d people, and that each person can transfer their share directly via bank transfer (WhatsApp orders are bank transfer only).]",
				formatNaira(activeTotal), tableName, people, formatNaira(perPerson), transferInfo, formatNaira(activeTotal), formatNaira(perPerson), people,
			))
		} else {
			sections = append(sections, fmt.Sprintf(
				"[BILL SPLIT REQUEST: Customer is asking to split a bill for %d people, but no active table or order was found. Ask them to confirm their table number (e.g. Table 1 or Table 2) so you can look up their bill and calculate the exact split for them.]",
				people,
			))
		}
	}

	// 5. Quick Status Check ("Status" / "Where is my food?" / "where is my order?")
	lowerText := strings.ToLower(incomingText)
	isStatusQuery := strings.Contains(lowerText, "status") ||
		strings.Contains(lowerText, "where is my food") ||
		strings.Contains(lowerText, "where is my order") ||
		strings.Contains(lowerText, "where is my drink") ||
		strings.Contains(lowerText, "how far with my food") ||
		strings.Contains(lowerText, "any update on my order")

	if isStatusQuery && activeOrder != nil {
		riderNote := ""
		for _, part := range strings.Split(activeOrder.ServerNotes, "|") {
			p := strings.TrimSpace(part)
			if strings.HasPrefix(strings.ToLower(p), "rider:") {
				riderNote = p
				break
			}
		}

		statusSummary := ""
		switch activeOrder.Status {
		case models.OrderStatusStaged:
			statusSummary = fmt.Sprintf("Order #%s (Total: ₦%s) is staged and awaiting payment confirmation.", activeOrder.OrderID, formatNaira(activeOrder.Total))
		case models.OrderStatusPending, models.OrderStatusProcessing:
			if riderNote != "" {
				statusSummary = fmt.Sprintf("Order #%s is on its way with the dispatch rider (%s).", activeOrder.OrderID, riderNote)
			} else {
				statusSummary = fmt.Sprintf("Order #%s is currently being prepared by our kitchen and bar team.", activeOrder.OrderID)
			}
		case models.OrderStatusFulfilled:
			statusSummary = fmt.Sprintf("Order #%s has been fulfilled and delivered. We hope you enjoyed it!", activeOrder.OrderID)
		}

		if statusSummary != "" {
			sections = append(sections, fmt.Sprintf(
				"[LIVE STATUS QUERY DETECTED: Customer is asking for order status. Live Status: %s Quote this status clearly and concisely to the customer now.]",
				statusSummary,
			))
		}
	}

	// 6. Smart Complementary Pairings ("Since you love Suya...")
	if pairing := DetectComplementaryPairingSuggestion(prof, incomingText); pairing != "" {
		sections = append(sections, pairing)
	}

	// 7. Post-meal Feedback & Reporting
	var fulfilledOrderID string
	var fulfilledTime int64
	_ = db.RawDB().QueryRow(`
		SELECT o.order_id, o.updated_at
		FROM orders o
		JOIN ai_conversation_orders aco ON o.order_id = aco.order_id
		WHERE aco.phone = ? AND o.status = 'FULFILLED'
		ORDER BY o.updated_at DESC
		LIMIT 1`, normPhone).Scan(&fulfilledOrderID, &fulfilledTime)

	if fulfilledOrderID != "" && time.Since(time.Unix(fulfilledTime, 0)) < 48*time.Hour {
		var fbCount int
		_ = db.RawDB().QueryRow(`SELECT COUNT(*) FROM order_feedback WHERE order_id = ?`, fulfilledOrderID).Scan(&fbCount)
		lower := strings.ToLower(incomingText)
		isFeedback := strings.Contains(lower, "good") || strings.Contains(lower, "great") ||
			strings.Contains(lower, "delicious") || strings.Contains(lower, "tasty") ||
			strings.Contains(lower, "loved") || strings.Contains(lower, "bad") ||
			strings.Contains(lower, "terrible") || strings.Contains(lower, "late") ||
			strings.Contains(lower, "cold") || strings.Contains(lower, "salty") ||
			strings.Contains(lower, "sweet") || strings.Contains(lower, "nice") ||
			strings.Contains(lower, "enjoyed")

		if isFeedback {
			_ = RecordCustomerFeedback(db, normPhone, fulfilledOrderID, incomingText)
			sections = append(sections, fmt.Sprintf(
				"[POST-MEAL FEEDBACK RECORDED for Order #%s: Customer provided feedback (\"%s\"). Warmly thank them for their feedback and confirm that our kitchen and management value their dining experience.]",
				fulfilledOrderID, incomingText,
			))
		} else if fbCount == 0 {
			sections = append(sections, fmt.Sprintf(
				"[POST-MEAL FEEDBACK: Customer's recent Order #%s was fulfilled/delivered. If appropriate, warmly check in: \"How was your meal?\"]",
				fulfilledOrderID,
			))
		}
	}

	if len(sections) == 0 {
		return ""
	}

	return strings.Join(sections, "\n\n")
}

// RecordCustomerFeedback stores customer feedback for an order.
func RecordCustomerFeedback(db database.DB, phone, orderID, comment string) error {
	if db == nil || strings.TrimSpace(comment) == "" {
		return nil
	}
	normPhone := normalizeAIPhone(phone)
	id := fmt.Sprintf("fb_%s_%d", normPhone, time.Now().UnixNano())
	sentiment := classifySentiment(comment)
	rating := 5
	if sentiment == "negative" {
		rating = 2
	} else if sentiment == "neutral" {
		rating = 4
	}
	_, err := db.RawDB().Exec(`
		INSERT INTO order_feedback (id, order_id, phone, rating, sentiment, comment, created_at)
		VALUES (?, ?, ?, ?, ?, ?, unixepoch())`,
		id, orderID, normPhone, rating, sentiment, comment)
	return err
}

func classifySentiment(text string) string {
	lower := strings.ToLower(text)
	positiveKeywords := []string{"good", "great", "excellent", "delicious", "tasty", "love", "loved", "nice", "fast", "sweet", "enjoyed", "thank", "thanks", "amazing", "wonderful", "perfect"}
	negativeKeywords := []string{"bad", "poor", "terrible", "slow", "cold", "late", "salty", "worst", "wrong", "hate", "unhappy", "delay", "horrible"}

	posCount := 0
	for _, kw := range positiveKeywords {
		if strings.Contains(lower, kw) {
			posCount++
		}
	}
	negCount := 0
	for _, kw := range negativeKeywords {
		if strings.Contains(lower, kw) {
			negCount++
		}
	}
	if negCount > posCount {
		return "negative"
	}
	if posCount > 0 {
		return "positive"
	}
	return "neutral"
}
