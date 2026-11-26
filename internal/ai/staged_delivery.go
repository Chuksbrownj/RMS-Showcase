package ai

import (
	"fmt"
	"log"
	"math"
	"net/url"
	"strings"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/officialmsc/rms/internal/models"
)

// extraChargeAmount resolves an extra charge against a bill subtotal.
//
// The settings screen lets a workspace define either a fixed amount or a
// percentage. The percentage was previously summed as if "10" meant ten naira,
// so a 10% delivery fee on a ₦25,000 order was billed as ₦10. Storing the
// charge definition (type + percentage) and resolving it here keeps the bill
// editable and makes the total correct.
func extraChargeAmount(ch models.ExtraCharge, subtotal float64) float64 {
	if strings.EqualFold(strings.TrimSpace(ch.Type), "percent") ||
		strings.EqualFold(strings.TrimSpace(ch.Type), "percentage") {
		amount := subtotal * ch.Amount / 100
		return math.Round(amount*100) / 100
	}
	if ch.Amount < 0 {
		return 0
	}
	return math.Round(ch.Amount*100) / 100
}

func extraChargesTotal(charges []models.ExtraCharge, subtotal float64) float64 {
	var total float64
	for _, ch := range charges {
		total += extraChargeAmount(ch, subtotal)
	}
	return math.Round(total*100) / 100
}

func deliveryAddressFromOrder(order *models.MasterOrder) string {
	if order == nil {
		return ""
	}
	addr := strings.TrimSpace(order.TableLabel)
	if strings.HasPrefix(strings.ToLower(addr), "delivery:") {
		addr = strings.TrimSpace(addr[len("delivery:"):])
	}
	return addr
}

func deliveryAddressComplete(raw string) bool {
	addr := strings.TrimSpace(raw)
	if addr == "" {
		return false
	}
	switch strings.ToLower(addr) {
	case "my house", "my place", "my address", "home", "office", "lagos", "abuja", "nigeria", "unknown", "none":
		return false
	}
	fields := strings.Fields(addr)
	if len(fields) >= 3 {
		return true
	}
	// Accept concise "<number> <street>" formats such as "12A Admiralty"
	hasDigit := false
	for _, r := range addr {
		if r >= '0' && r <= '9' {
			hasDigit = true
			break
		}
	}
	return hasDigit && len(fields) >= 2
}

// recordStagedPayment writes the payment transaction for a confirmed WhatsApp
// order.
//
// The transaction is written when staff confirm the money arrived, not when the
// order is eventually marked Delivered. That keeps the accounting honest: the
// guest has paid, so the transaction exists, while the order can stay PENDING
// until the rider actually hands it over.
//
// It is idempotent by order id. A double-click on "Payment Confirmed" must not
// record the same money twice.
func (h *AIHandler) recordStagedPayment(order *models.MasterOrder, method string) error {
	if order == nil {
		return fmt.Errorf("no order")
	}
	method = strings.TrimSpace(method)
	mLower := strings.ToLower(method)
	if method == "" || strings.Contains(mLower, "cash") || strings.Contains(mLower, "card") || strings.Contains(mLower, "atm") {
		method = "WhatsApp Transfer"
	}

	var existing int
	if err := h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, order.OrderID).Scan(&existing); err != nil {
		return err
	}
	if existing > 0 {
		log.Printf("[AI] payment already recorded for staged order %s; not recording a second transaction", order.OrderID)
		return nil
	}

	items := make([]models.TransactionItem, 0, len(order.Items))
	for _, it := range order.Items {
		items = append(items, models.TransactionItem{
			ID:       it.ItemID,
			Name:     it.Name,
			Price:    it.UnitPrice,
			Quantity: it.Quantity,
			Subtotal: math.Round(it.UnitPrice*float64(it.Quantity)*100) / 100,
			Entity:   string(it.EntityID),
		})
	}

	tx := &models.Transaction{
		ID:                "tx_ai_" + order.OrderID,
		OrderID:           order.OrderID,
		WorkspaceID:       string(order.WorkspaceID),
		Timestamp:         time.Now().UnixMilli(),
		Items:             items,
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
		Waiter:            order.WaiterName,
		ServerRole:        "AI Assistant",
		Status:            "PAID",
		ServerNotes:       "WhatsApp order confirmed",
	}

	if err := h.db.RecordTransaction(tx); err != nil {
		// A retry can race the first request between the count above and the
		// insert. The deterministic id then trips the primary key; that means
		// the payment is already recorded, which is the outcome we wanted.
		if strings.Contains(strings.ToLower(err.Error()), "unique") {
			log.Printf("[AI] payment for staged order %s raced an existing transaction; treating as recorded", order.OrderID)
			return nil
		}
		return err
	}
	if h.hub != nil {
		h.hub.BroadcastTransactionRecorded(tx)
	}
	log.Printf("[AI] payment recorded for staged order %s: %s %.2f via %s",
		order.OrderID, order.OrderType, order.Total, method)
	return nil
}

func stagedConfirmationMessage(order *models.MasterOrder) string {
	orderNum := order.OrderID
	if orderNum == "" {
		orderNum = fmt.Sprintf("%d", order.OrderNumber)
	}

	if order.OrderType == "DELIVERY" {
		return fmt.Sprintf("Payment confirmed! ✅\nOrder #%s is being prepared for dispatch. Our rider will contact you shortly.", orderNum)
	}

	tableRef := strings.TrimSpace(order.TableLabel)
	isPickup := strings.Contains(strings.ToLower(tableRef), "pickup") ||
		strings.Contains(strings.ToLower(tableRef), "pick-up") ||
		strings.Contains(strings.ToLower(tableRef), "pick up") ||
		strings.Contains(strings.ToLower(order.ServerNotes), "pickup")
	isWalkIn := order.OrderType == "WALK_IN" ||
		tableRef == "" ||
		strings.EqualFold(tableRef, "Takeout") ||
		strings.HasPrefix(strings.ToLower(tableRef), "walk")

	if isPickup {
		return fmt.Sprintf("*PAYMENT CONFIRMED!*\n\nYour ₦%s payment for Pickup order *#%s* has been received. Your order is being prepared — please collect at the counter with *#%s*.",
			formatNaira(order.Total), orderNum, orderNum)
	}

	if !isWalkIn {
		return fmt.Sprintf("*PAYMENT CONFIRMED!*\n\nYour ₦%s payment for order *#%s* has been received. Staff will serve *%s*, or collect at the counter with *#%s*.",
			formatNaira(order.Total), orderNum, tableRef, orderNum)
	}

	return fmt.Sprintf("*PAYMENT CONFIRMED!*\n\nYour ₦%s payment for order *#%s* has been received. Collect at the counter with *#%s*.",
		formatNaira(order.Total), orderNum, orderNum)
}

// MarkStagedOrderDelivered closes a paid delivery order.
//
// "Delivered" is a fulfillment action only. The money was recorded when staff
// confirmed payment, so this endpoint deliberately does not create or alter a
// transaction; it sets FULFILLED, which removes the order from active bills and
// tells every POS terminal to refresh.
func (h *AIHandler) MarkStagedOrderDelivered(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))

	var stagedOrderID, linkedOrderID, orderStage string
	err := h.db.RawDB().QueryRow(`
		SELECT COALESCE(staged_order_id, ''), COALESCE(linked_order_id, ''), COALESCE(order_stage, '')
		FROM ai_conversations WHERE phone = ?`, phone).Scan(&stagedOrderID, &linkedOrderID, &orderStage)
	if err != nil {
		return c.Status(404).JSON(fiber.Map{"error": "conversation not found"})
	}

	orderID := strings.TrimSpace(stagedOrderID)
	if orderID == "" {
		orderID = strings.TrimSpace(linkedOrderID)
	}
	if orderID == "" {
		return c.Status(404).JSON(fiber.Map{"error": "no delivery order is linked to this conversation"})
	}
	if owned, owner := IsOrderOwnedByAnotherPhone(h.db, orderID, phone); owned {
		log.Printf("[AI] MarkStagedOrderDelivered: blocked cross-chat delivery mark for %s via %s (owned by %s)", orderID, phone, owner)
		return c.Status(409).JSON(fiber.Map{"error": "this order belongs to another customer conversation"})
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil || order == nil {
		return c.Status(404).JSON(fiber.Map{"error": "order not found"})
	}
	if order.OrderType != "DELIVERY" {
		return c.Status(400).JSON(fiber.Map{"error": "only delivery orders are marked Delivered from the chat"})
	}

	if order.Status == models.OrderStatusCancelled {
		_, _ = h.db.RawDB().Exec(`UPDATE ai_conversations SET staged_order_id = '', receipt_url = '', order_stage = 'CANCELLED', updated_at = unixepoch() WHERE phone = ?`, phone)
		return c.Status(200).JSON(fiber.Map{
			"ok":                true,
			"already_cancelled": true,
			"order_id":          order.OrderID,
			"order_number":      order.OrderNumber,
			"status":            string(order.Status),
			"message":           "Order was already cancelled; staging panel dismissed",
		})
	}
	if order.Status == models.OrderStatusFulfilled {
		_, _ = h.db.RawDB().Exec(`UPDATE ai_conversations SET staged_order_id = '', receipt_url = '', updated_at = unixepoch() WHERE phone = ?`, phone)
		return c.JSON(fiber.Map{
			"ok":                true,
			"already_delivered": true,
			"order_id":          order.OrderID,
			"order_number":      order.OrderNumber,
			"status":            string(order.Status),
		})
	}

	var paid int
	if err := h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, order.OrderID).Scan(&paid); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "could not verify payment: " + err.Error()})
	}
	if paid == 0 {
		return c.Status(409).JSON(fiber.Map{"error": "payment has not been recorded for this order yet"})
	}

	if order.Status == models.OrderStatusStaged {
		return c.Status(409).JSON(fiber.Map{"error": "confirm payment before marking this order Delivered"})
	}

	if err := h.db.UpdateOrderStatus(order.OrderID, models.OrderStatusFulfilled); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to update order status: " + err.Error()})
	}
	order.Status = models.OrderStatusFulfilled

	_, _ = h.db.RawDB().Exec(`
		UPDATE ai_conversation_orders
		SET status = ?, linked_at = unixepoch()
		WHERE phone = ? AND order_id = ?`,
		string(models.OrderStatusFulfilled), phone, order.OrderID)

	// Keep the conversation stage CONFIRMED but drop the pointer to the staged
	// order. The frontend hides the delivery panel once it is no longer set,
	// and a second Delivered action is therefore impossible.
	_, _ = h.db.RawDB().Exec(`
		UPDATE ai_conversations
		SET staged_order_id = '', receipt_url = '', updated_at = unixepoch()
		WHERE phone = ?`, phone)

	if h.orderBridge != nil {
		h.orderBridge.AnnounceOrderChanged(order, "delivered")
	}

	msg := fmt.Sprintf("Order #%s has been delivered. Thank you for choosing UJ Kitchen and Bar!", order.OrderID)
	if err := sendViaBridge(h.db, phone, msg); err != nil {
		log.Printf("[AI] MarkStagedOrderDelivered: delivery confirmation warning for %s: %v", phone, err)
	}

	return c.JSON(fiber.Map{
		"ok":           true,
		"order_id":     order.OrderID,
		"order_number": order.OrderNumber,
		"order_stage":  orderStage,
		"status":       string(order.Status),
	})
}

// UpdateStagedDeliveryAddress lets staff correct a delivery address from the
// staging panel before the bill is paid.
//
// The assistant is told to collect house number, street, area and landmark, but
// a customer can still send an incomplete address and a model can still accept
// it. Without this endpoint the only way to fix it was to cancel the order and
// start again, which loses the items the guest already chose.
func extractDeliveryRecipientName(rawLabel string) string {
	s := strings.TrimSpace(rawLabel)
	if strings.HasPrefix(strings.ToLower(s), "delivery:") {
		s = strings.TrimSpace(s[len("delivery:"):])
	}
	if idx := strings.Index(s, " - "); idx > 0 {
		head := strings.TrimSpace(s[:idx])
		if strings.HasPrefix(strings.ToLower(head), "name:") {
			head = strings.TrimSpace(head[len("name:"):])
		}
		if p := strings.Index(head, "("); p > 0 {
			head = strings.TrimSpace(head[:p])
		}
		if c := strings.Index(head, ","); c > 0 {
			head = strings.TrimSpace(head[:c])
		}
		head = strings.Trim(head, " \t:-,;.|/")
		if head != "" {
			hasLetter := false
			digits := 0
			for _, r := range head {
				if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') {
					hasLetter = true
				} else if r >= '0' && r <= '9' {
					digits++
				}
			}
			if hasLetter && digits < 5 && len(head) <= 60 {
				return head
			}
		}
	}
	return ""
}

func (h *AIHandler) UpdateStagedDeliveryAddress(c *fiber.Ctx) error {
	rawPhoneParam, _ := url.PathUnescape(c.Params("phone"))
	if strings.TrimSpace(rawPhoneParam) == "" {
		rawPhoneParam = c.Params("phone")
	}
	convKey, _, _, _ := LookupConversationIdentity(h.db, rawPhoneParam)
	phone := normalizeAIPhone(convKey)
	if phone == "" {
		phone = normalizeAIPhone(rawPhoneParam)
	}
	var req struct {
		CustomerName  string `json:"customer_name"`
		CustomerPhone string `json:"customer_phone"`
		Address       string `json:"address"`
		Landmark      string `json:"landmark"`
		Notify        bool   `json:"notify"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	custName := strings.TrimSpace(req.CustomerName)
	rawPhone := strings.TrimSpace(req.CustomerPhone)
	custPhone := ""
	if strings.EqualFold(rawPhone, "whatsapp") || strings.EqualFold(rawPhone, "whatsapp chat") {
		custPhone = "WhatsApp"
	} else {
		custPhone = SanitizePhoneInput(h.db, phone, rawPhone)
	}
	address := strings.TrimSpace(req.Address)
	landmark := strings.TrimSpace(req.Landmark)
	if landmark != "" && !strings.Contains(strings.ToLower(address), strings.ToLower(landmark)) {
		if address != "" {
			address += ", "
		}
		address += "Landmark: " + landmark
	}
	if !deliveryAddressComplete(address) {
		return c.Status(400).JSON(fiber.Map{"error": "enter delivery address (number and street name; landmark is optional)"})
	}

	fullDetails := address
	if custName != "" && custPhone != "" {
		fullDetails = fmt.Sprintf("%s (%s) - %s", custName, custPhone, address)
	} else if custName != "" {
		fullDetails = fmt.Sprintf("%s - %s", custName, address)
	} else if custPhone != "" {
		fullDetails = fmt.Sprintf("(%s) - %s", custPhone, address)
	}

	var stagedOrderID, linkedOrderID string
	err := h.db.RawDB().QueryRow(`
		SELECT COALESCE(staged_order_id, ''), COALESCE(linked_order_id, '')
		FROM ai_conversations WHERE phone = ?`, phone).Scan(&stagedOrderID, &linkedOrderID)
	if err != nil {
		return c.Status(404).JSON(fiber.Map{"error": "conversation not found"})
	}
	orderID := strings.TrimSpace(stagedOrderID)
	if orderID == "" {
		orderID = strings.TrimSpace(linkedOrderID)
	}
	if orderID == "" {
		return c.Status(404).JSON(fiber.Map{"error": "no delivery order is linked to this conversation"})
	}
	if owned, owner := IsOrderOwnedByAnotherPhone(h.db, orderID, phone); owned {
		log.Printf("[AI] UpdateStagedDeliveryAddress: blocked cross-chat address edit for %s via %s (owned by %s)", orderID, phone, owner)
		return c.Status(409).JSON(fiber.Map{"error": "this order belongs to another customer conversation"})
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil || order == nil {
		return c.Status(404).JSON(fiber.Map{"error": "order not found"})
	}
	if order.OrderType != "DELIVERY" {
		return c.Status(400).JSON(fiber.Map{"error": "this conversation is not a delivery order"})
	}
	if order.Status != models.OrderStatusStaged {
		return c.Status(409).JSON(fiber.Map{"error": "the address can only be changed before payment is confirmed"})
	}

	newLabel := "Delivery: " + fullDetails
	newNotes := "Delivery Address: " + fullDetails
	if strings.TrimSpace(order.ServerNotes) != "" && !strings.Contains(order.ServerNotes, "Delivery Address:") {
		newNotes = strings.TrimSpace(order.ServerNotes) + " | " + newNotes
	}
	if _, err := h.db.RawDB().Exec(`UPDATE orders SET table_label = ?, server_notes = ? WHERE order_id = ?`,
		newLabel, newNotes, order.OrderID); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to update address: " + err.Error()})
	}
	if custName != "" {
		_, _ = h.db.RawDB().Exec(`
			UPDATE ai_conversations
			SET customer_name = CASE
				WHEN COALESCE(TRIM(customer_name), '') IN ('', 'Guest', 'Customer', 'Unknown') THEN ?
				ELSE customer_name
			END
			WHERE phone = ?`, custName, phone)
	}

	if req.Notify {
		msg := fmt.Sprintf("We have updated your delivery details for order #%s to: %s.", order.OrderID, fullDetails)
		if err := sendViaBridge(h.db, phone, msg); err != nil {
			log.Printf("[AI] UpdateStagedDeliveryAddress: notification warning for %s: %v", phone, err)
		}
	}

	return c.JSON(fiber.Map{
		"ok":               true,
		"order_id":         order.OrderID,
		"delivery_address": fullDetails,
		"table_label":      newLabel,
	})
}

// SendRiderDetails records who is carrying the order and tells the customer.
//
// Stage 11 of the delivery flow. Between "payment confirmed" and the knock on
// the door the customer otherwise hears nothing, so a guest who is waiting has
// no idea whether anyone is coming and phones the restaurant to ask. The rider's
// name and number go onto the order as well, so the next staff member to open
// the bill can see who has it instead of guessing.
//
// This is a dispatch action only: it never records money and never changes the
// order's payment status. Delivered is still the only thing that closes it.
func (h *AIHandler) SendRiderDetails(c *fiber.Ctx) error {
	phone := normalizeAIPhone(c.Params("phone"))

	var req struct {
		Name  string `json:"name"`
		Phone string `json:"phone"`
	}
	if err := c.BodyParser(&req); err != nil {
		return c.Status(400).JSON(fiber.Map{"error": "invalid payload"})
	}

	riderName := strings.TrimSpace(req.Name)
	riderPhone := strings.TrimSpace(req.Phone)
	if riderName == "" {
		return c.Status(400).JSON(fiber.Map{"error": "enter the rider's name"})
	}
	if len(strings.Trim(riderPhone, "+-() ")) < 7 {
		return c.Status(400).JSON(fiber.Map{"error": "enter the rider's phone number so the customer can reach them"})
	}

	var stagedOrderID, linkedOrderID string
	if err := h.db.RawDB().QueryRow(`
		SELECT COALESCE(staged_order_id, ''), COALESCE(linked_order_id, '')
		FROM ai_conversations WHERE phone = ?`, phone).Scan(&stagedOrderID, &linkedOrderID); err != nil {
		return c.Status(404).JSON(fiber.Map{"error": "conversation not found"})
	}
	orderID := strings.TrimSpace(stagedOrderID)
	if orderID == "" {
		orderID = strings.TrimSpace(linkedOrderID)
	}
	if orderID == "" {
		return c.Status(404).JSON(fiber.Map{"error": "no delivery order is linked to this conversation"})
	}
	if owned, owner := IsOrderOwnedByAnotherPhone(h.db, orderID, phone); owned {
		log.Printf("[AI] SendRiderDetails: blocked cross-chat rider dispatch for %s via %s (owned by %s)", orderID, phone, owner)
		return c.Status(409).JSON(fiber.Map{"error": "this order belongs to another customer conversation"})
	}

	order, err := h.db.GetOrder(orderID)
	if err != nil || order == nil {
		return c.Status(404).JSON(fiber.Map{"error": "order not found"})
	}
	if order.OrderType != "DELIVERY" {
		return c.Status(400).JSON(fiber.Map{"error": "only a delivery order has a rider"})
	}
	if order.Status == models.OrderStatusFulfilled {
		return c.Status(409).JSON(fiber.Map{"error": "this order has already been delivered"})
	}
	if order.Status == models.OrderStatusStaged {
		return c.Status(409).JSON(fiber.Map{"error": "confirm the payment before assigning a rider"})
	}

	var paid int
	if err := h.db.RawDB().QueryRow(`SELECT COUNT(*) FROM transactions WHERE order_id = ?`, order.OrderID).Scan(&paid); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "could not verify payment: " + err.Error()})
	}
	if paid == 0 {
		return c.Status(409).JSON(fiber.Map{"error": "payment has not been recorded for this order yet"})
	}

	// Replacing the rider must not stack two names in the notes, so any previous
	// rider line is dropped before the new one is appended.
	riderLine := fmt.Sprintf("Rider: %s (%s)", riderName, riderPhone)
	notes := make([]string, 0, 4)
	for _, part := range strings.Split(order.ServerNotes, "|") {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" || strings.HasPrefix(strings.ToLower(trimmed), "rider:") {
			continue
		}
		notes = append(notes, trimmed)
	}
	notes = append(notes, riderLine)
	newNotes := strings.Join(notes, " | ")

	if _, err := h.db.RawDB().Exec(`UPDATE orders SET server_notes = ? WHERE order_id = ?`, newNotes, order.OrderID); err != nil {
		return c.Status(500).JSON(fiber.Map{"error": "failed to save the rider details: " + err.Error()})
	}
	if h.orderBridge != nil {
		order.ServerNotes = newNotes
		h.orderBridge.AnnounceOrderChanged(order, "rider-assigned")
	}

	msg := fmt.Sprintf("Your order #%s is on its way.\n\nRider: %s\nPhone: %s\n\nThey will call on arrival.",
		order.OrderID, riderName, riderPhone)
	deliveryErr := sendViaBridge(h.db, phone, msg)
	delivered := (deliveryErr == nil)
	warnMsg := ""
	if deliveryErr != nil {
		log.Printf("[AI] SendRiderDetails: sendViaBridge warning for %s: %v", phone, deliveryErr)
		warnMsg = fmt.Sprintf("Rider saved, but WhatsApp delivery failed (%v). Ensure WhatsApp is connected or message the customer directly.", deliveryErr)
	}

	return c.JSON(fiber.Map{
		"ok":           true,
		"delivered":    delivered,
		"warning":      warnMsg,
		"order_id":     order.OrderID,
		"order_number": order.OrderNumber,
		"rider_name":   riderName,
		"rider_phone":  riderPhone,
		"server_notes": newNotes,
	})
}
