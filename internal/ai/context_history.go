package ai

import (
	"fmt"
	"sort"
	"strings"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

const (
	maxHistoryMessages  = 12
	maxHistoryLineRunes = 220
)

// buildRecentTranscriptBlock returns the chronological recent conversation
// turns for `phone` (excluding `currentMsgID`) so the AI understands follow-ups,
// quantities, pronouns, and what staff or phone replies already communicated.
func (h *AIHandler) buildRecentTranscriptBlock(phone, currentMsgID string) string {
	if h == nil || h.db == nil || h.db.RawDB() == nil || phone == "" {
		return ""
	}

	rows, err := h.db.RawDB().Query(`
		SELECT id, is_from_me, COALESCE(text, ''), COALESCE(media_url, ''), COALESCE(quoted_text, ''), COALESCE(deleted_for_everyone, 0)
		FROM ai_messages
		WHERE phone = ? AND id != ?
		ORDER BY timestamp DESC, rowid DESC
		LIMIT ?`,
		phone, currentMsgID, maxHistoryMessages)
	if err != nil {
		return ""
	}
	defer rows.Close()

	type turn struct {
		id         string
		fromMe     bool
		text       string
		mediaURL   string
		quotedText string
	}
	var rev []turn
	for rows.Next() {
		var id, text, mediaURL, quotedText string
		var fromMe, deleted bool
		if err := rows.Scan(&id, &fromMe, &text, &mediaURL, &quotedText, &deleted); err != nil {
			continue
		}
		if deleted {
			continue
		}
		summary := summarizeHistoryTurn(text, mediaURL)
		if summary == "" {
			continue
		}
		rev = append(rev, turn{id: id, fromMe: fromMe, text: summary, mediaURL: mediaURL, quotedText: summarizeHistoryTurn(quotedText, "")})
	}
	if len(rev) == 0 {
		return ""
	}

	// Count trailing consecutive customer messages (oldest order ends at rev[0]) so the AI knows
	// when a guest sent multiple messages in a burst and can tag a specific [[QUOTE:id]].
	trailingCustomer := 0
	for i := 0; i < len(rev) && !rev[i].fromMe; i++ {
		trailingCustomer++
	}

	var b strings.Builder
	b.WriteString("Recent Conversation History (oldest -> newest; use this for context on what was already discussed):\n")
	for i := len(rev) - 1; i >= 0; i-- {
		speaker := "Customer"
		if rev[i].fromMe {
			speaker = "Restaurant/AI"
		}
		line := rev[i].text
		if rev[i].quotedText != "" {
			line = fmt.Sprintf("[replying to %q] %s", rev[i].quotedText, line)
		}
		if !rev[i].fromMe && trailingCustomer >= 1 && i < trailingCustomer && rev[i].id != "" {
			b.WriteString(fmt.Sprintf("- %s [msg:%s]: %s\n", speaker, rev[i].id, line))
		} else {
			b.WriteString(fmt.Sprintf("- %s: %s\n", speaker, line))
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

func summarizeHistoryTurn(rawText, mediaURL string) string {
	t := strings.TrimSpace(rawText)
	if t == "" {
		if mediaURL != "" {
			return "[Media attachment]"
		}
		return ""
	}

	// Collapse huge previously-sent full menu dumps into a tiny placeholder so
	// LLM prompt tokens stay small and replies stay fast.
	if strings.Contains(t, "*UJ RESTAURANT - MENU*") || strings.Contains(t, "### RESTAURANT") || len([]rune(t)) > 480 && strings.Count(t, "\n") >= 8 {
		return "[Sent segmented menu / long list to customer]"
	}

	t = strings.ReplaceAll(t, "\r\n", "\n")
	lines := strings.Split(t, "\n")
	for i, l := range lines {
		lines[i] = strings.TrimSpace(l)
	}
	single := strings.Join(lines, " | ")
	single = strings.TrimSpace(strings.Trim(single, "|"))
	runes := []rune(single)
	if len(runes) > maxHistoryLineRunes {
		single = string(runes[:maxHistoryLineRunes-3]) + "..."
	}
	return single
}

// isMenuOrFoodQuery reports whether the customer's current turn or recent chat
// requests the menu, food options, or prices so we attach the segmented guide.
func isMenuOrFoodQuery(currentText string) bool {
	low := strings.ToLower(strings.TrimSpace(currentText))
	if low == "" {
		return false
	}
	for _, kw := range []string{
		"menu", "price", "list", "what do you have", "what you have",
		"what's available", "whats available", "wetin", "food", "eat",
		"swallow", "rice", "soup", "protein", "drinks", "bar", "grill",
		"plaintain", "plantain", "moi", "moimoi", "eba", "semo", "egusi",
	} {
		if strings.Contains(low, kw) {
			return true
		}
	}
	return false
}

// buildMenuSegmentOverview builds a compact category-segment overview from live
// in-stock inventory so the AI replies quickly and presents large menus in
// clear categories (Swallow, Rice & Pasta, Soup & Stews, Protein, Sides & Extras, etc.).
func (h *AIHandler) buildMenuSegmentOverview() string {
	if h == nil || h.db == nil {
		return ""
	}
	invItems, err := h.db.ListInventoryScoped("", false)
	if err != nil {
		return ""
	}
	aiAvail := database.GetAIMenuAvailabilityMap(h.db)

	restGrouped := map[string][]string{}
	barGrouped := map[string][]string{}
	exclGrouped := map[string][]string{}
	var disabledToday []string
	totalItems := 0
	for _, it := range invItems {
		name := strings.TrimSpace(it.Name)
		if it.IsRawIngredient || name == "" {
			continue
		}
		if flag, exists := aiAvail[it.ItemID]; exists && !flag {
			disabledToday = append(disabledToday, name)
			continue
		}
		if it.Quantity <= 0 {
			continue
		}
		seg := models.ResolveDishSegment(name, it.EntityID, string(it.ProductGroup), it.MenuSegment)
		ws := strings.ToUpper(strings.TrimSpace(it.WorkspaceID))
		ent := strings.ToUpper(strings.TrimSpace(it.EntityID))
		pg := strings.ToUpper(strings.TrimSpace(string(it.ProductGroup)))
		switch {
		case ent == "KITCHEN" || (ws == "" && (pg == "STANDARD" || pg == "EXCLUSIVE")):
			exclGrouped[seg] = append(exclGrouped[seg], name)
		case ws == "BAR_GRILL" || ent == "BAR" || ent == "GRILL" || ent == "BAR_GRILL":
			barGrouped[seg] = append(barGrouped[seg], name)
		default:
			restGrouped[seg] = append(restGrouped[seg], name)
		}
		totalItems++
	}
	if totalItems == 0 {
		return ""
	}

	formatGroup := func(grouped map[string][]string) []string {
		seen := map[string]bool{}
		var parts []string
		for _, seg := range models.MenuSegmentOrder {
			items := grouped[seg]
			if len(items) == 0 {
				continue
			}
			seen[seg] = true
			sort.Strings(items)
			if len(items) > 8 {
				items = append(items[:8], fmt.Sprintf("+%d more", len(items)-8))
			}
			parts = append(parts, fmt.Sprintf("*%s*: %s", seg, strings.Join(items, ", ")))
		}
		for seg, items := range grouped {
			if seen[seg] || len(items) == 0 {
				continue
			}
			sort.Strings(items)
			parts = append(parts, fmt.Sprintf("*%s*: %s", seg, strings.Join(items, ", ")))
		}
		return parts
	}

	var sections []string
	if rp := formatGroup(restGrouped); len(rp) > 0 {
		sections = append(sections, "### RESTAURANT (LIST FIRST):\n"+strings.Join(rp, "\n"))
	}
	if bp := formatGroup(barGrouped); len(bp) > 0 {
		sections = append(sections, "### BAR & GRILL (LIST AFTER RESTAURANT):\n"+strings.Join(bp, "\n"))
	}
	if ep := formatGroup(exclGrouped); len(ep) > 0 {
		sections = append(sections, "### EXCLUSIVE:\n"+strings.Join(ep, "\n"))
	}

	if len(disabledToday) > 0 {
		sort.Strings(disabledToday)
		sections = append(sections, fmt.Sprintf("UNAVAILABLE ON TODAY'S MENU (DO NOT list or accept orders for these): %s", strings.Join(disabledToday, ", ")))
	}

	return "Menu Segmentation Guide (ALWAYS list all ### RESTAURANT sections FIRST before ### BAR & GRILL segments start, then ### EXCLUSIVE, ALL inside ONE SINGLE WhatsApp message using exact prices from get_menu. Put each *Segment* heading ONCE above its items (never repeat 'Protein:' or any subcategory name in front of items, and never list empty subcategory headings at the bottom)):\n" +
		strings.Join(sections, "\n")
}
