package cravey

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"math/big"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/orders"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

type Service struct {
	db         database.DB
	hub        *wshub.Hub
	dispatcher OrderDispatcher
	client     *Client

	ingestMu     sync.Mutex
	statusMu     sync.Mutex
	lastMenuAt   string
	lastOrderAt  string
	lastMenuErr  string
	lastOrderErr string

	menuTimerMu sync.Mutex
	menuTimer   *time.Timer
	started     bool

	stopOnce sync.Once
	stopCh   chan struct{}
}

func NewService(db database.DB, hub *wshub.Hub, dispatcher OrderDispatcher) *Service {
	svc := &Service{
		db:         db,
		hub:        hub,
		dispatcher: dispatcher,
		client:     NewClient(),
		stopCh:     make(chan struct{}),
	}
	if err := ensureSchema(db); err != nil {
		log.Printf("[CRAVEY] schema init failed: %v", err)
	}
	return svc
}

func (s *Service) Start() {
	s.statusMu.Lock()
	s.started = true
	s.statusMu.Unlock()
	go func() {
		// Wait briefly on startup for DB/settings readiness before first sync.
		select {
		case <-time.After(3 * time.Second):
		case <-s.stopCh:
			return
		}

		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		_ = s.SyncMenuNow(ctx)
		_, _ = s.PollOrdersNow(ctx)
		cancel()

		orderTicker := time.NewTicker(10 * time.Second)
		menuTicker := time.NewTicker(60 * time.Second)
		defer orderTicker.Stop()
		defer menuTicker.Stop()

		for {
			select {
			case <-s.stopCh:
				return
			case <-orderTicker.C:
				ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				if _, err := s.PollOrdersNow(ctx); err != nil {
					log.Printf("[CRAVEY] poll orders error: %v", err)
				}
				cancel()
			case <-menuTicker.C:
				ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
				if err := s.SyncMenuNow(ctx); err != nil {
					log.Printf("[CRAVEY] menu sync error: %v", err)
				}
				cancel()
			}
		}
	}()
}

func (s *Service) Stop() {
	s.stopOnce.Do(func() {
		close(s.stopCh)
	})
}

// ScheduleMenuSync debounces a menu push after POS inventory or bank settings change.
func (s *Service) ScheduleMenuSync() {
	s.menuTimerMu.Lock()
	defer s.menuTimerMu.Unlock()
	if s.menuTimer != nil {
		s.menuTimer.Stop()
	}
	s.menuTimer = time.AfterFunc(2*time.Second, func() {
		select {
		case <-s.stopCh:
			return
		default:
		}
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		_ = s.SyncMenuNow(ctx)
	})
}

func (s *Service) GetConfig() Config {
	cfg := loadConfigFromDB(s.db)
	s.statusMu.Lock()
	cfg.LastMenuSyncAt = s.lastMenuAt
	cfg.LastOrderSync = s.lastOrderAt
	switch {
	case s.lastOrderErr != "" && s.lastMenuErr != "":
		cfg.LastError = s.lastOrderErr + " | " + s.lastMenuErr
	case s.lastOrderErr != "":
		cfg.LastError = s.lastOrderErr
	default:
		cfg.LastError = s.lastMenuErr
	}
	s.statusMu.Unlock()
	return cfg
}

func (s *Service) UpdateConfig(next Config) (Config, error) {
	curr := loadConfigFromDB(s.db)
	if strings.TrimSpace(next.APIURL) == "" {
		next.APIURL = curr.APIURL
	}
	if strings.TrimSpace(next.APIKey) == "" {
		next.APIKey = curr.APIKey
	}
	if strings.TrimSpace(next.RestaurantID) == "" {
		next.RestaurantID = curr.RestaurantID
	}
	if err := saveConfigToDB(s.db, next); err != nil {
		return Config{}, err
	}
	s.statusMu.Lock()
	isStarted := s.started
	s.statusMu.Unlock()
	if next.Enabled && isStarted {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			_ = s.SyncMenuNow(ctx)
			_, _ = s.PollOrdersNow(ctx)
		}()
	}
	return s.GetConfig(), nil
}

func (s *Service) setMenuError(err error) {
	s.statusMu.Lock()
	defer s.statusMu.Unlock()
	if err == nil {
		s.lastMenuErr = ""
		return
	}
	if apiErr, ok := err.(*APIError); ok && (apiErr.StatusCode == 404 || apiErr.StatusCode == 405) {
		s.lastMenuErr = "Live Cravey server is on v0.1 (GET-only menu). Order sync works; upgrade Cravey backend to v0.2 to enable live menu push."
		return
	}
	s.lastMenuErr = err.Error()
}

func (s *Service) setOrderError(err error) {
	s.statusMu.Lock()
	if err != nil {
		s.lastOrderErr = err.Error()
	} else {
		s.lastOrderErr = ""
	}
	s.statusMu.Unlock()
}

func emojiForCategory(category, name string) string {
	lower := strings.ToLower(category + " " + name)
	switch {
	case strings.Contains(lower, "jollof") || strings.Contains(lower, "rice"):
		return "🍛"
	case strings.Contains(lower, "suya") || strings.Contains(lower, "grill") || strings.Contains(lower, "fish") || strings.Contains(lower, "chicken") || strings.Contains(lower, "turkey") || strings.Contains(lower, "beef"):
		return "🍖"
	case strings.Contains(lower, "drink") || strings.Contains(lower, "chapman") || strings.Contains(lower, "beer") || strings.Contains(lower, "wine") || strings.Contains(lower, "cocktail") || strings.Contains(lower, "bar") || strings.Contains(lower, "juice") || strings.Contains(lower, "water"):
		return "🍹"
	case strings.Contains(lower, "noodle") || strings.Contains(lower, "pasta"):
		return "🍜"
	case strings.Contains(lower, "chop") || strings.Contains(lower, "snack") || strings.Contains(lower, "wing"):
		return "🥟"
	default:
		return "🍽️"
	}
}

func resolveMenuWorkspace(rec models.InventoryRecord) string {
	ws := strings.ToUpper(strings.TrimSpace(rec.WorkspaceID))
	if ws == string(models.WorkspaceBarGrill) || ws == string(models.WorkspaceRestaurant) {
		return ws
	}
	pg := strings.ToUpper(strings.TrimSpace(string(rec.ProductGroup)))
	ent := strings.ToUpper(strings.TrimSpace(rec.EntityID))
	if pg == string(models.ProductGroupBar) || pg == string(models.ProductGroupGrill) || ent == string(models.EntityBar) || ent == string(models.EntityGrill) {
		return string(models.WorkspaceBarGrill)
	}
	return string(models.WorkspaceRestaurant)
}

// BuildMenuSyncRequest builds the live Cravey menu payload directly from RMS inventory.
func (s *Service) BuildMenuSyncRequest() (MenuSyncRequest, error) {
	cfg := loadConfigFromDB(s.db)
	items, err := s.db.ListInventory()
	if err != nil {
		return MenuSyncRequest{}, err
	}
	aiAvail := database.GetAIMenuAvailabilityMap(s.db)

	menuItems := make([]MenuSyncItem, 0, len(items))
	for _, it := range items {
		if it.IsRawIngredient || strings.TrimSpace(it.Name) == "" || it.SellingPriceCents <= 0 {
			continue
		}
		avail := it.Quantity > 0
		if flag, ok := aiAvail[it.ItemID]; ok && !flag {
			avail = false
		}
		cat := strings.TrimSpace(it.MenuSegment)
		if cat == "" {
			cat = strings.TrimSpace(string(it.ProductGroup))
		}
		if cat == "" {
			cat = "Main"
		}
		ws := resolveMenuWorkspace(it)
		menuItems = append(menuItems, MenuSyncItem{
			ID:          it.ItemID,
			Name:        strings.TrimSpace(it.Name),
			PriceNaira:  int64(math.Round(float64(it.SellingPriceCents) / 100.0)),
			WorkspaceID: ws,
			Category:    cat,
			Emoji:       emojiForCategory(cat, it.Name),
			InStock:     avail,
		})
	}
	sort.Slice(menuItems, func(i, j int) bool {
		if menuItems[i].WorkspaceID != menuItems[j].WorkspaceID {
			return menuItems[i].WorkspaceID < menuItems[j].WorkspaceID
		}
		if menuItems[i].Category != menuItems[j].Category {
			return menuItems[i].Category < menuItems[j].Category
		}
		return strings.ToLower(menuItems[i].Name) < strings.ToLower(menuItems[j].Name)
	})
	for i := range menuItems {
		menuItems[i].SortOrder = i + 1
	}

	workspaceBanks := map[string]BankSyncDetails{}
	for _, ws := range []string{string(models.WorkspaceRestaurant), string(models.WorkspaceBarGrill), "WHATSAPP"} {
		p := orders.PaymentDetailsForWorkspace(s.db, ws)
		if p.Configured() {
			workspaceBanks[ws] = BankSyncDetails{
				BankName:      p.BankName,
				AccountName:   p.AccountName,
				AccountNumber: p.AccountNumber,
			}
		}
	}
	primary := workspaceBanks[string(models.WorkspaceRestaurant)]
	if primary.AccountNumber == "" {
		primary = workspaceBanks["WHATSAPP"]
	}
	if primary.AccountNumber == "" {
		primary = workspaceBanks[string(models.WorkspaceBarGrill)]
	}

	return MenuSyncRequest{
		Items:               menuItems,
		Replace:             true,
		BankName:            primary.BankName,
		AccountName:         primary.AccountName,
		AccountNumber:       primary.AccountNumber,
		PaymentInstructions: "Transfer the exact order total and tap I've Paid (upload receipt or transfer reference if available). Your order enters confirmation immediately.",
		WorkspaceBanks:      workspaceBanks,
		OrderingPaused:      cfg.OrderingPaused,
		OrderingPauseReason: cfg.PauseReason,
		TaxRate:             resolveTaxRate(s.db, string(models.WorkspaceRestaurant)),
	}, nil
}

func (s *Service) SyncMenuNow(ctx context.Context) error {
	cfg := loadConfigFromDB(s.db)
	if !cfg.Enabled || strings.TrimSpace(cfg.APIURL) == "" {
		return nil
	}

	req, err := s.BuildMenuSyncRequest()
	if err != nil {
		s.setMenuError(err)
		return err
	}

	if err := s.client.SyncMenu(ctx, cfg.APIURL, cfg.APIKey, cfg.RestaurantID, req); err != nil {
		s.setMenuError(err)
		return err
	}
	s.statusMu.Lock()
	s.lastMenuAt = time.Now().UTC().Format(time.RFC3339)
	s.lastMenuErr = ""
	s.statusMu.Unlock()
	return nil
}

func (s *Service) PollOrdersNow(ctx context.Context) (int, error) {
	cfg := loadConfigFromDB(s.db)
	if !cfg.Enabled || strings.TrimSpace(cfg.APIURL) == "" {
		return 0, nil
	}

	resp, err := s.client.FetchOnlineOrders(ctx, cfg.APIURL, cfg.APIKey, cfg.RestaurantID)
	if err != nil {
		s.setOrderError(err)
		return 0, err
	}

	imported := 0
	for _, remote := range resp.Orders {
		created, err := s.ingestRemoteOrder(remote)
		if err != nil {
			log.Printf("[CRAVEY] failed ingesting order %s: %v", remote.ID, err)
			continue
		}
		if created {
			imported++
		}
	}

	s.statusMu.Lock()
	s.lastOrderAt = time.Now().UTC().Format(time.RFC3339)
	s.lastOrderErr = ""
	s.statusMu.Unlock()
	return imported, nil
}

func generateCraveyRMSOrderID() string {
	const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	var sb strings.Builder
	sb.WriteString("CRV-")
	for i := 0; i < 6; i++ {
		n, err := rand.Int(rand.Reader, big.NewInt(int64(len(chars))))
		if err != nil {
			return fmt.Sprintf("CRV-%d", time.Now().UnixNano()%1000000)
		}
		sb.WriteByte(chars[n.Int64()])
	}
	return sb.String()
}

func nextOrderNumber(db database.DB) int {
	if db == nil || db.RawDB() == nil {
		return 101
	}
	var maxNum sql.NullInt64
	_ = db.RawDB().QueryRow(`SELECT MAX(order_number) FROM orders`).Scan(&maxNum)
	if !maxNum.Valid || maxNum.Int64 < 100 {
		return 101
	}
	return int(maxNum.Int64) + 1
}

func resolveTaxRate(db database.DB, workspaceID string) float64 {
	settings, err := db.GetSettingsScoped(workspaceID)
	if err != nil || settings == nil {
		return 0.0
	}
	if taxesRaw, ok := settings["taxes"]; ok {
		if taxesMap, ok := taxesRaw.(map[string]interface{}); ok {
			if tr, ok := taxesMap["globalTaxRate"]; ok {
				if f, ok := toFloat(tr); ok {
					return f / 100.0
				}
			}
		}
	}
	for _, k := range []string{"tax_rate", "globalTaxRate"} {
		if tr, ok := settings[k]; ok {
			if f, ok := toFloat(tr); ok {
				return f / 100.0
			}
		}
	}
	return 0.0
}

func toFloat(v interface{}) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil
	default:
		return 0, false
	}
}

func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

func (s *Service) ingestRemoteOrder(remote RemoteOrder) (bool, error) {
	s.ingestMu.Lock()
	defer s.ingestMu.Unlock()

	if strings.TrimSpace(remote.ID) == "" || len(remote.Lines) == 0 {
		return false, nil
	}

	eventsBytes, _ := json.Marshal(remote.Events)
	existing, err := getLink(s.db, remote.ID)
	if err == nil && existing != nil {
		// Update existing link metadata without clobbering RMS-side state.
		changed := existing.ReceiptData == "" && remote.ReceiptData != ""
		existing.RemoteStatus = remote.Status
		existing.EventsJSON = string(eventsBytes)
		existing.UpdatedAt = remote.UpdatedAt
		if remote.ReceiptData != "" {
			existing.ReceiptData = remote.ReceiptData
		}
		if remote.PaymentReference != "" {
			existing.PaymentReference = remote.PaymentReference
		}
		if remote.DriverName != "" {
			existing.DriverName = remote.DriverName
		}
		if remote.DriverPhone != "" {
			existing.DriverPhone = remote.DriverPhone
		}
		_ = upsertLink(s.db, existing)
		if changed && s.hub != nil {
			s.hub.BroadcastCraveyUpdated(map[string]interface{}{
				"action":          "receipt_updated",
				"cravey_order_id": existing.CraveyOrderID,
				"rms_order_id":    existing.RMSOrderID,
				"workspace_id":    existing.WorkspaceID,
			})
		}
		return false, nil
	}

	// Do not backfill old historical terminal orders as new POS bills.
	switch strings.ToLower(strings.TrimSpace(remote.Status)) {
	case "delivered", "fulfilled", "cancelled", "payment_rejected":
		_ = upsertLink(s.db, &linkRow{
			CraveyOrderID:    remote.ID,
			UserID:           remote.UserID,
			WorkspaceID:      strings.ToUpper(strings.TrimSpace(remote.WorkspaceID)),
			Fulfillment:      remote.Fulfillment,
			TableLabel:       remote.TableLabel,
			Address:          remote.Address,
			CustomerName:     remote.Customer.Name,
			CustomerHandle:   remote.Customer.Handle,
			CustomerEmail:    remote.Customer.Email,
			CustomerPhone:    remote.CustomerPhone,
			Note:             remote.Note,
			PaymentMethod:    remote.PaymentMethod,
			PaymentStatus:    remote.PaymentStatus,
			PaymentReference: remote.PaymentReference,
			ReceiptData:      remote.ReceiptData,
			ClaimCode:        remote.ClaimCode,
			DriverName:       remote.DriverName,
			DriverPhone:      remote.DriverPhone,
			RemoteStatus:     remote.Status,
			EventsJSON:       string(eventsBytes),
			PlacedAt:         remote.PlacedAt,
			UpdatedAt:        remote.UpdatedAt,
		})
		return false, nil
	}

	invRecords, _ := s.db.ListInventory()
	byID := make(map[string]models.InventoryRecord, len(invRecords))
	byName := make(map[string]models.InventoryRecord, len(invRecords))
	for _, r := range invRecords {
		byID[r.ItemID] = r
		byName[strings.ToLower(strings.TrimSpace(r.Name))] = r
	}

	orderItems := make([]models.OrderItem, 0, len(remote.Lines))
	var subtotal float64
	var restCount, barCount int
	for _, line := range remote.Lines {
		qty := int(line.Quantity)
		if qty <= 0 {
			qty = 1
		}
		inv, matched := byID[line.ItemID]
		if !matched {
			inv, matched = byName[strings.ToLower(strings.TrimSpace(line.Name))]
		}

		itemID := line.ItemID
		itemName := line.Name
		unitPrice := line.UnitPrice
		var entityID models.EntityID = models.EntityRestaurant
		var prodGroup models.ProductGroup = models.ProductGroupFood

		if matched {
			itemID = inv.ItemID
			itemName = inv.Name
			if inv.SellingPriceCents > 0 {
				unitPrice = float64(inv.SellingPriceCents) / 100.0
			}
			entityID = models.EntityID(inv.EntityID)
			prodGroup = inv.ProductGroup
			if resolveMenuWorkspace(inv) == string(models.WorkspaceBarGrill) {
				barCount++
			} else {
				restCount++
			}
		} else {
			if unitPrice <= 0 && remote.Total > 0 {
				unitPrice = remote.Total / float64(qty)
			}
			restCount++
		}
		if itemName == "" {
			itemName = itemID
		}
		orderItems = append(orderItems, models.OrderItem{
			ItemID:       itemID,
			EntityID:     entityID,
			ProductGroup: prodGroup,
			Name:         itemName,
			UnitPrice:    round2(unitPrice),
			Quantity:     qty,
		})
		subtotal += round2(unitPrice) * float64(qty)
	}
	subtotal = round2(subtotal)

	ws := strings.ToUpper(strings.TrimSpace(remote.WorkspaceID))
	if ws != string(models.WorkspaceRestaurant) && ws != string(models.WorkspaceBarGrill) {
		if barCount > 0 && restCount == 0 {
			ws = string(models.WorkspaceBarGrill)
		} else {
			ws = string(models.WorkspaceRestaurant)
		}
	}

	taxRate := resolveTaxRate(s.db, ws)
	tax := round2(subtotal * taxRate)
	total := round2(subtotal + tax)

	custName := strings.TrimSpace(remote.Customer.Name)
	if custName == "" {
		custName = strings.TrimSpace(remote.Customer.Handle)
	}
	if custName == "" {
		custName = "Cravey Guest"
	}

	orderType := "WALK_IN"
	tableID := ""
	tableLabel := ""
	fulfillment := strings.ToLower(strings.TrimSpace(remote.Fulfillment))
	switch fulfillment {
	case "delivery":
		orderType = "DELIVERY"
		addr := strings.TrimSpace(remote.Address)
		if remote.CustomerPhone != "" {
			tableLabel = fmt.Sprintf("Delivery: %s (%s) - %s", custName, remote.CustomerPhone, addr)
		} else {
			tableLabel = fmt.Sprintf("Delivery: %s - %s", custName, addr)
		}
	case "dine_in", "dine-in", "dinein":
		orderType = "DINE_IN"
		rawTbl := strings.TrimSpace(remote.TableLabel)
		tableLabel = fmt.Sprintf("Cravey Dine-In: %s (%s)", rawTbl, custName)
		if s.db != nil && s.db.RawDB() != nil {
			if rows, qErr := s.db.RawDB().Query(`SELECT id, COALESCE(label, ''), table_number FROM tables WHERE workspace_id = ?`, ws); qErr == nil {
				for rows.Next() {
					var tblID, tblLabel string
					var tblNum int
					if err := rows.Scan(&tblID, &tblLabel, &tblNum); err != nil {
						continue
					}
					if strings.EqualFold(tblID, rawTbl) ||
						(tblLabel != "" && strings.EqualFold(tblLabel, rawTbl)) ||
						strings.EqualFold(fmt.Sprintf("%d", tblNum), rawTbl) ||
						strings.EqualFold(fmt.Sprintf("Table %d", tblNum), rawTbl) ||
						strings.EqualFold(fmt.Sprintf("Table %02d", tblNum), rawTbl) {
						tableID = tblID
						if tblLabel != "" {
							tableLabel = tblLabel
						} else {
							tableLabel = fmt.Sprintf("Table %02d", tblNum)
						}
						break
					}
				}
				rows.Close()
			}
		}
	default:
		fulfillment = "pickup"
		orderType = "WALK_IN"
		tableLabel = fmt.Sprintf("Cravey Pickup · %s", custName)
	}

	notesParts := []string{
		fmt.Sprintf("Cravey #%s", remote.ID),
		fmt.Sprintf("Customer: %s (%s)", custName, remote.Customer.Handle),
	}
	if remote.CustomerPhone != "" {
		notesParts = append(notesParts, "Phone: "+remote.CustomerPhone)
	}
	if remote.ClaimCode != "" {
		notesParts = append(notesParts, "Claim Code: "+remote.ClaimCode)
	}
	if remote.PaymentReference != "" {
		notesParts = append(notesParts, "Transfer Ref: "+remote.PaymentReference)
	}
	if remote.Note != "" {
		notesParts = append(notesParts, "Note: "+remote.Note)
	}

	rmsOrderID := generateCraveyRMSOrderID()
	orderNum := nextOrderNumber(s.db)
	masterOrder := &models.MasterOrder{
		OrderID:           rmsOrderID,
		OrderNumber:       orderNum,
		OrderType:         orderType,
		WorkspaceID:       models.WorkspaceID(ws),
		Source:            models.SourceCraveyApp,
		TableID:           tableID,
		TableLabel:        tableLabel,
		WaiterName:        "Cravey App",
		Items:             orderItems,
		Subtotal:          subtotal,
		Tax:               tax,
		ExtraCharges:      []models.ExtraCharge{},
		ExtraChargesTotal: 0,
		Total:             total,
		Status:            models.OrderStatusStaged,
		ServerNotes:       strings.Join(notesParts, " | "),
		InventoryDeducted: false,
		CreatedAt:         time.Now().UTC(),
	}

	if err := s.db.PersistOrder(masterOrder); err != nil {
		return false, err
	}

	paymentStatus := strings.TrimSpace(remote.PaymentStatus)
	if paymentStatus == "" {
		paymentStatus = "pending_verification"
	}

	link := &linkRow{
		CraveyOrderID:    remote.ID,
		RMSOrderID:       rmsOrderID,
		UserID:           remote.UserID,
		WorkspaceID:      ws,
		Fulfillment:      fulfillment,
		TableLabel:       tableLabel,
		Address:          remote.Address,
		CustomerName:     custName,
		CustomerHandle:   remote.Customer.Handle,
		CustomerEmail:    remote.Customer.Email,
		CustomerPhone:    remote.CustomerPhone,
		Note:             remote.Note,
		PaymentMethod:    remote.PaymentMethod,
		PaymentStatus:    paymentStatus,
		PaymentReference: remote.PaymentReference,
		ReceiptData:      remote.ReceiptData,
		ClaimCode:        remote.ClaimCode,
		DriverName:       remote.DriverName,
		DriverPhone:      remote.DriverPhone,
		RemoteStatus:     remote.Status,
		EventsJSON:       string(eventsBytes),
		PlacedAt:         remote.PlacedAt,
		UpdatedAt:        remote.UpdatedAt,
	}
	if err := upsertLink(s.db, link); err != nil {
		return false, err
	}

	// Best-effort stamp rmsOrderId back to Cravey without marking payment verified yet.
	cfg := loadConfigFromDB(s.db)
	if cfg.Enabled && cfg.APIURL != "" {
		go func(cid, rid string) {
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			_ = s.client.PatchOrderStatus(ctx, cfg.APIURL, cfg.APIKey, cid, StatusPatchRequest{
				Status:        remote.Status,
				Note:          fmt.Sprintf("Received at UJ Station (Order #%d) — awaiting payment confirmation", orderNum),
				PaymentStatus: paymentStatus,
				RMSOrderID:    rid,
			})
		}(remote.ID, rmsOrderID)
	}

	// Notify live POS terminals immediately (always Bell-type "order" for WS delivery).
	notif := models.Notification{
		ID:            uuid.NewString(),
		Type:          "order",
		Message:       fmt.Sprintf("New Cravey %s order #%d from %s — verify payment", strings.ReplaceAll(fulfillment, "_", " "), orderNum, custName),
		TargetID:      rmsOrderID,
		ActionContext: "open_cravey_orders",
		WorkspaceID:   ws,
		Severity:      "INFO",
	}
	if err := s.db.AddNotification(&notif); err == nil && s.hub != nil {
		s.hub.BroadcastNotification(notif, "")
	}
	if s.hub != nil {
		s.hub.BroadcastCraveyUpdated(map[string]interface{}{
			"action":          "order_staged",
			"cravey_order_id": remote.ID,
			"rms_order_id":    rmsOrderID,
			"order_number":    orderNum,
			"workspace_id":    ws,
			"customer_name":   custName,
		})
	}
	return true, nil
}

func (s *Service) ListOrders(workspaceScope, filter string) ([]StagedOrderView, error) {
	return listViews(s.db, workspaceScope, filter)
}

func extraChargeAmount(ch models.ExtraCharge, subtotal float64) float64 {
	if strings.EqualFold(strings.TrimSpace(ch.Type), "percent") ||
		strings.EqualFold(strings.TrimSpace(ch.Type), "percentage") {
		return round2(subtotal * ch.Amount / 100.0)
	}
	if ch.Amount < 0 {
		return 0
	}
	return round2(ch.Amount)
}

func (s *Service) AddCharges(ctx context.Context, idOrRMSID string, charges []models.ExtraCharge) (*StagedOrderView, error) {
	link, err := getLink(s.db, idOrRMSID)
	if err != nil {
		return nil, fmt.Errorf("cravey order not found")
	}
	order, err := s.db.GetOrder(link.RMSOrderID)
	if err != nil || order == nil {
		return nil, fmt.Errorf("linked RMS order not found")
	}
	if order.Status != models.OrderStatusStaged {
		return nil, fmt.Errorf("payment already confirmed; charges can only be edited while awaiting verification")
	}

	var extraTotal float64
	for _, ch := range charges {
		extraTotal += extraChargeAmount(ch, order.Subtotal)
	}
	extraTotal = round2(extraTotal)
	newTotal := round2(order.Subtotal + order.Tax + extraTotal)
	if err := s.db.UpdateOrderExtraCharges(order.OrderID, charges, extraTotal, newTotal); err != nil {
		return nil, err
	}

	cfg := loadConfigFromDB(s.db)
	if cfg.Enabled && cfg.APIURL != "" {
		patchErr := s.client.PatchOrderStatus(ctx, cfg.APIURL, cfg.APIKey, link.CraveyOrderID, StatusPatchRequest{
			Status:            link.RemoteStatus,
			Note:              fmt.Sprintf("Updated bill total (includes ₦%.0f delivery/extra fee)", extraTotal),
			Total:             &newTotal,
			ExtraChargesTotal: &extraTotal,
			RMSOrderID:        order.OrderID,
		})
		if patchErr != nil {
			link.LastSyncError = patchErr.Error()
		} else {
			link.LastSyncError = ""
		}
		_ = upsertLink(s.db, link)
	}

	view := buildView(s.db, *link)
	if s.hub != nil {
		s.hub.BroadcastCraveyUpdated(map[string]interface{}{
			"action":          "charges_updated",
			"cravey_order_id": link.CraveyOrderID,
			"rms_order_id":    link.RMSOrderID,
			"workspace_id":    view.WorkspaceID,
		})
	}
	return &view, nil
}

func (s *Service) ConfirmPayment(ctx context.Context, idOrRMSID, paymentMethod, actorName, actorRole string) (*StagedOrderView, bool, error) {
	link, err := getLink(s.db, idOrRMSID)
	if err != nil {
		return nil, false, fmt.Errorf("cravey order not found")
	}
	order, err := s.db.GetOrder(link.RMSOrderID)
	if err != nil || order == nil {
		return nil, false, fmt.Errorf("linked RMS order not found")
	}

	if order.Status == models.OrderStatusCancelled {
		return nil, false, fmt.Errorf("this order was cancelled and cannot be confirmed")
	}
	if order.Status != models.OrderStatusStaged {
		view := buildView(s.db, *link)
		return &view, true, nil
	}

	method := strings.TrimSpace(paymentMethod)
	if method == "" {
		method = "Cravey Transfer"
	}

	// Record transaction atomically before releasing to kitchen/Pending Bills.
	var paidCnt int
	if err := s.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ? AND UPPER(COALESCE(status, 'PAID')) != 'REFUNDED'`, order.OrderID).Scan(&paidCnt); err != nil {
		return nil, false, err
	}
	if paidCnt == 0 {
		txItems := make([]models.TransactionItem, 0, len(order.Items))
		for _, it := range order.Items {
			txItems = append(txItems, models.TransactionItem{
				ID:       it.ItemID,
				Name:     it.Name,
				Price:    it.UnitPrice,
				Quantity: it.Quantity,
				Subtotal: round2(it.UnitPrice * float64(it.Quantity)),
				Entity:   string(it.EntityID),
			})
		}
		if actorName == "" {
			actorName = "Cashier"
		}
		if actorRole == "" {
			actorRole = "Staff"
		}
		tx := &models.Transaction{
			ID:                "tx_cravey_" + order.OrderID,
			OrderID:           order.OrderID,
			WorkspaceID:       string(order.WorkspaceID),
			Timestamp:         time.Now().UnixMilli(),
			Items:             txItems,
			Subtotal:          order.Subtotal,
			Tax:               order.Tax,
			Total:             order.Total,
			GrossAllocation:   order.Total,
			NetAmount:         order.Total,
			AmountPaid:        order.Total,
			ExtraCharges:      order.ExtraCharges,
			ExtraChargesTotal: order.ExtraChargesTotal,
			PaymentMethod:     method,
			OrderType:         order.OrderType,
			Table:             order.TableLabel,
			Waiter:            actorName,
			ServerRole:        actorRole,
			Status:            "PAID",
			ServerNotes:       fmt.Sprintf("Cravey App #%s verified by %s", link.CraveyOrderID, actorName),
		}
		if err := s.db.RecordTransaction(tx); err != nil {
			if !strings.Contains(strings.ToLower(err.Error()), "unique") {
				return nil, false, err
			}
		} else if s.hub != nil {
			s.hub.BroadcastTransactionRecorded(tx)
		}
	}

	// Deduct inventory once payment is verified (best-effort if stock count drifted slightly).
	if !order.InventoryDeducted && len(order.Items) > 0 {
		deductions := make([]database.StockDeduction, 0, len(order.Items))
		for _, it := range order.Items {
			if it.Quantity > 0 {
				deductions = append(deductions, database.StockDeduction{
					ItemID:   it.ItemID,
					Quantity: float64(it.Quantity),
				})
			}
		}
		if len(deductions) > 0 {
			if dErr := s.db.DeductInventoryBatch(deductions); dErr != nil {
				log.Printf("[CRAVEY] non-fatal inventory deduction notice for %s: %v", order.OrderID, dErr)
			} else {
				order.InventoryDeducted = true
				_, _ = s.db.RawDB().Exec(`UPDATE orders SET inventory_deducted = 1 WHERE order_id = ?`, order.OrderID)
			}
		}
	}

	if err := s.db.UpdateOrderStatus(order.OrderID, models.OrderStatusPending); err != nil {
		return nil, false, err
	}
	order.Status = models.OrderStatusPending

	// Ensure POS Pending Bills / KDS sees the confirmed ticket immediately.
	if s.dispatcher != nil {
		s.dispatcher.DispatchAIOrderToKitchen(order)
		s.dispatcher.AnnounceOrderChanged(order, "created")
	}

	link.PaymentStatus = "verified"
	link.RemoteStatus = "confirmed"
	cfg := loadConfigFromDB(s.db)
	if cfg.Enabled && cfg.APIURL != "" {
		totalCopy := order.Total
		extraCopy := order.ExtraChargesTotal
		if patchErr := s.client.PatchOrderStatus(ctx, cfg.APIURL, cfg.APIKey, link.CraveyOrderID, StatusPatchRequest{
			Status:            "confirmed",
			Note:              fmt.Sprintf("Payment verified! Order #%d is in preparation.", order.OrderNumber),
			PaymentStatus:     "verified",
			Total:             &totalCopy,
			ExtraChargesTotal: &extraCopy,
			RMSOrderID:        order.OrderID,
		}); patchErr != nil {
			link.LastSyncError = patchErr.Error()
		} else {
			link.LastSyncError = ""
		}
	}
	_ = upsertLink(s.db, link)

	if s.hub != nil {
		s.hub.BroadcastCraveyUpdated(map[string]interface{}{
			"action":          "payment_confirmed",
			"cravey_order_id": link.CraveyOrderID,
			"rms_order_id":    order.OrderID,
			"workspace_id":    string(order.WorkspaceID),
		})
	}
	view := buildView(s.db, *link)
	return &view, false, nil
}

func (s *Service) RejectPayment(ctx context.Context, idOrRMSID, reason string) (*StagedOrderView, error) {
	link, err := getLink(s.db, idOrRMSID)
	if err != nil {
		return nil, fmt.Errorf("cravey order not found")
	}
	order, err := s.db.GetOrder(link.RMSOrderID)
	if err != nil || order == nil {
		return nil, fmt.Errorf("linked RMS order not found")
	}
	if order.Status != models.OrderStatusStaged {
		return nil, fmt.Errorf("only staged orders awaiting verification can be payment-rejected")
	}

	if err := s.db.UpdateOrderStatus(order.OrderID, models.OrderStatusCancelled); err != nil {
		return nil, err
	}
	order.Status = models.OrderStatusCancelled

	if s.dispatcher != nil {
		s.dispatcher.AnnounceOrderChanged(order, "cancelled")
	}

	note := strings.TrimSpace(reason)
	if note == "" {
		note = "Transfer could not be verified. Please check with your bank or contact UJ Kitchen."
	}
	link.PaymentStatus = "rejected"
	link.RemoteStatus = "payment_rejected"
	cfg := loadConfigFromDB(s.db)
	if cfg.Enabled && cfg.APIURL != "" {
		if patchErr := s.client.PatchOrderStatus(ctx, cfg.APIURL, cfg.APIKey, link.CraveyOrderID, StatusPatchRequest{
			Status:        "payment_rejected",
			Note:          note,
			PaymentStatus: "rejected",
			RMSOrderID:    order.OrderID,
		}); patchErr != nil {
			link.LastSyncError = patchErr.Error()
		} else {
			link.LastSyncError = ""
		}
	}
	_ = upsertLink(s.db, link)

	if s.hub != nil {
		s.hub.BroadcastCraveyUpdated(map[string]interface{}{
			"action":          "payment_rejected",
			"cravey_order_id": link.CraveyOrderID,
			"rms_order_id":    order.OrderID,
			"workspace_id":    string(order.WorkspaceID),
		})
	}
	view := buildView(s.db, *link)
	return &view, nil
}

func (s *Service) AssignRider(ctx context.Context, idOrRMSID, riderName, riderPhone string) (*StagedOrderView, error) {
	riderName = strings.TrimSpace(riderName)
	riderPhone = strings.TrimSpace(riderPhone)
	if riderName == "" {
		return nil, fmt.Errorf("rider name is required")
	}
	if len(strings.Trim(riderPhone, "+-() ")) < 7 {
		return nil, fmt.Errorf("valid rider phone number is required")
	}

	link, err := getLink(s.db, idOrRMSID)
	if err != nil {
		return nil, fmt.Errorf("cravey order not found")
	}
	order, err := s.db.GetOrder(link.RMSOrderID)
	if err != nil || order == nil {
		return nil, fmt.Errorf("linked RMS order not found")
	}
	if order.Status == models.OrderStatusStaged {
		return nil, fmt.Errorf("confirm payment before dispatching a rider")
	}
	if order.Status == models.OrderStatusCancelled {
		return nil, fmt.Errorf("order is cancelled")
	}

	riderLine := fmt.Sprintf("Rider: %s (%s)", riderName, riderPhone)
	var parts []string
	for _, seg := range strings.Split(order.ServerNotes, "|") {
		tr := strings.TrimSpace(seg)
		if tr == "" || strings.HasPrefix(strings.ToLower(tr), "rider:") {
			continue
		}
		parts = append(parts, tr)
	}
	parts = append(parts, riderLine)
	_ = s.db.UpdateOrderNotes(order.OrderID, strings.Join(parts, " | "))

	link.DriverName = riderName
	link.DriverPhone = riderPhone
	link.RemoteStatus = "out_for_delivery"
	cfg := loadConfigFromDB(s.db)
	if cfg.Enabled && cfg.APIURL != "" {
		if patchErr := s.client.PatchOrderStatus(ctx, cfg.APIURL, cfg.APIKey, link.CraveyOrderID, StatusPatchRequest{
			Status:      "out_for_delivery",
			Note:        fmt.Sprintf("Out for delivery with %s (%s)", riderName, riderPhone),
			DriverName:  riderName,
			DriverPhone: riderPhone,
			RMSOrderID:  order.OrderID,
		}); patchErr != nil {
			link.LastSyncError = patchErr.Error()
		} else {
			link.LastSyncError = ""
		}
	}
	_ = upsertLink(s.db, link)

	if s.dispatcher != nil {
		order.ServerNotes = strings.Join(parts, " | ")
		s.dispatcher.AnnounceOrderChanged(order, "rider-assigned")
	}
	if s.hub != nil {
		s.hub.BroadcastCraveyUpdated(map[string]interface{}{
			"action":          "rider_assigned",
			"cravey_order_id": link.CraveyOrderID,
			"rms_order_id":    order.OrderID,
			"workspace_id":    string(order.WorkspaceID),
		})
	}
	view := buildView(s.db, *link)
	return &view, nil
}

func (s *Service) UpdateFulfillmentStatus(ctx context.Context, idOrRMSID, remoteStatus, note string) (*StagedOrderView, error) {
	link, err := getLink(s.db, idOrRMSID)
	if err != nil {
		return nil, fmt.Errorf("cravey order not found")
	}
	order, err := s.db.GetOrder(link.RMSOrderID)
	if err != nil || order == nil {
		return nil, fmt.Errorf("linked RMS order not found")
	}

	target := strings.ToLower(strings.TrimSpace(remoteStatus))
	if target == "" {
		target = "delivered"
	}
	if target == "delivered" || target == "fulfilled" {
		if order.Status == models.OrderStatusStaged {
			return nil, fmt.Errorf("confirm payment before marking delivered")
		}
		if order.Status != models.OrderStatusFulfilled {
			if err := s.db.UpdateOrderStatus(order.OrderID, models.OrderStatusFulfilled); err != nil {
				return nil, err
			}
			order.Status = models.OrderStatusFulfilled
			if s.dispatcher != nil {
				s.dispatcher.AnnounceOrderChanged(order, "fulfilled")
			}
		}
		target = "delivered"
	} else if target == "preparing" && order.Status == models.OrderStatusPending {
		_ = s.db.UpdateOrderStatus(order.OrderID, models.OrderStatusProcessing)
	}

	if note == "" {
		switch target {
		case "preparing":
			note = "Kitchen is preparing your order"
		case "ready":
			note = "Order is ready for pickup / serving"
		case "delivered":
			note = "Order delivered. Enjoy your meal!"
		}
	}

	link.RemoteStatus = target
	cfg := loadConfigFromDB(s.db)
	if cfg.Enabled && cfg.APIURL != "" {
		if patchErr := s.client.PatchOrderStatus(ctx, cfg.APIURL, cfg.APIKey, link.CraveyOrderID, StatusPatchRequest{
			Status:     target,
			Note:       note,
			RMSOrderID: order.OrderID,
		}); patchErr != nil {
			link.LastSyncError = patchErr.Error()
		} else {
			link.LastSyncError = ""
		}
	}
	_ = upsertLink(s.db, link)

	if s.hub != nil {
		s.hub.BroadcastCraveyUpdated(map[string]interface{}{
			"action":          "status_updated",
			"cravey_order_id": link.CraveyOrderID,
			"rms_order_id":    order.OrderID,
			"remote_status":   target,
			"workspace_id":    string(order.WorkspaceID),
		})
	}
	view := buildView(s.db, *link)
	return &view, nil
}

// OnOrderStatusChanged forwards RMS kitchen/fulfillment/cancellation events to Cravey when linked.
func (s *Service) OnOrderStatusChanged(rmsOrderID, rmsStatus, note string) {
	if s == nil || s.db == nil || strings.TrimSpace(rmsOrderID) == "" {
		return
	}
	link, err := getLink(s.db, rmsOrderID)
	if err != nil || link == nil || link.CraveyOrderID == "" {
		return
	}
	mapped := ""
	switch strings.ToUpper(strings.TrimSpace(rmsStatus)) {
	case "PREPARING":
		mapped = "preparing"
	case "READY":
		mapped = "ready"
	case "FULFILLED":
		mapped = "delivered"
	case "CANCELLED":
		if link.PaymentStatus == "rejected" {
			return
		}
		mapped = "cancelled"
	default:
		return
	}
	go func(cid, status, msg string) {
		cfg := loadConfigFromDB(s.db)
		if !cfg.Enabled || cfg.APIURL == "" {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		if err := s.client.PatchOrderStatus(ctx, cfg.APIURL, cfg.APIKey, cid, StatusPatchRequest{
			Status:     status,
			Note:       msg,
			RMSOrderID: rmsOrderID,
		}); err != nil {
			log.Printf("[CRAVEY] status mirror failed for %s -> %s: %v", cid, status, err)
		}
	}(link.CraveyOrderID, mapped, note)
}

func (s *Service) OnMenuChanged() {
	if s != nil {
		s.ScheduleMenuSync()
	}
}
