package transactions_test

import (
	"testing"
	"time"

	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/models"
)

func TestRefundStatusUpdates(t *testing.T) {
	db, err := database.Open(":memory:", "")
	if err != nil {
		t.Fatalf("failed to open memory db: %v", err)
	}
	defer db.Close()

	// 1. Create a dummy original transaction
	items := []models.TransactionItem{
		{ID: "i1", Name: "Item 1", Price: 100, Quantity: 1},
		{ID: "i2", Name: "Item 2", Price: 200, Quantity: 1},
	}
	tx := &models.Transaction{
		ID:             "tx_original_1",
		OrderID:        "ord_1",
		WorkspaceID:    "RESTAURANT",
		Timestamp:      time.Now().UnixMilli(),
		Items:          items,
		Subtotal:       300,
		Tax:            0, // simplified
		Total:          300,
		AmountPaid:     300,
		PaymentMethod:  "Cash",
		OrderType:      "Dine-in",
		Table:          "Table 1",
		Waiter:         "op_1",
		ServerStaffID:  "op_1",
		ServerRole:     "WAITER",
	}

	err = db.RecordTransaction(tx)
	if err != nil {
		t.Fatalf("failed to record tx: %v", err)
	}

	// 2. Perform a partial refund
	refundReq := models.RefundRequest{
		RefundedItems: []int{0}, // Refund Item 1 (100)
		ManagerName:   "Manager 1",
	}
	
	err = db.RefundTransaction("tx_original_1", refundReq)
	if err != nil {
		t.Fatalf("failed to refund tx: %v", err)
	}

	// 3. Verify status is PARTIAL_REFUND
	all, err := db.GetTransactionsScoped("RESTAURANT")
	if err != nil {
		t.Fatalf("failed to get txs: %v", err)
	}

	var original models.Transaction
	var negative models.Transaction
	for _, t := range all {
		if t.ID == "tx_original_1" {
			original = t
		} else {
			negative = t
		}
	}

	if original.Status != "PARTIAL_REFUND" {
		t.Errorf("Expected original transaction status to be PARTIAL_REFUND, got %s", original.Status)
	}
	if original.RefundedAmount != 100 {
		t.Errorf("Expected refunded amount to be 100, got %f", original.RefundedAmount)
	}
	if negative.Total != -100 {
		t.Errorf("Expected negative balancing transaction to be -100, got %f", negative.Total)
	}
	if negative.Status == "PARTIAL_REFUND" || negative.Status == "REFUNDED" {
		t.Errorf("Negative balancing transaction should not have a refund status")
	}
}
