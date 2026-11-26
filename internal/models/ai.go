package models

type AIConversation struct {
	Phone           string `json:"phone"`
	CustomerName    string `json:"customer_name"`
	HandlingState   string `json:"handling_state"`
	WorkspaceID     string `json:"workspace_id"`
	LinkedOrderID   string `json:"linked_order_id"`
	LastMessageText   string `json:"last_message_text"`
	LastMessageAt     int64  `json:"last_message_at"`
	LastMessageFromMe bool   `json:"last_message_is_from_me"`
	UnreadCount       int    `json:"unread_count"`
	UpdatedAt         int64  `json:"updated_at"`
	JID             string `json:"jid"`

	// RealPhone is the guest's actual phone number (digits only) when WhatsApp
	// has revealed it. For accounts addressed by an opaque "@lid" identifier the
	// Phone field above is NOT a phone number, so staff-facing screens must show
	// DisplayPhone instead.
	RealPhone    string `json:"real_phone"`
	DisplayPhone string `json:"display_phone"`

	// NeedsHandover is raised when the assistant has told the guest that a
	// person has to step in — to take payment, or to bring the order. The
	// assistant cannot do either, so without this the chat looks like any other
	// quiet conversation and the request goes unnoticed until the guest gives
	// up and walks in to ask.
	NeedsHandover  bool   `json:"needs_handover"`
	HandoverReason string `json:"handover_reason,omitempty"`
	HandoverAt     int64  `json:"handover_at,omitempty"`

	// Orders this guest has placed, recovered from the order numbers the
	// assistant quotes. The order request itself carries no phone number, so
	// this is the only link between a WhatsApp chat and the bill.
	Orders []AIConversationOrder `json:"orders,omitempty"`

	// SuccessfulOrders contains only non-cancelled, non-stalled orders whose
	// payment was confirmed and/or delivery/fulfillment completed.
	SuccessfulOrders     []AIConversationOrder `json:"successful_orders,omitempty"`
	SuccessfulOrderCount int                   `json:"successful_order_count"`

	// Flow staging for chat-based Walk-in & Dine-In approval:
	// OrderStage: "" | "AWAITING_CHARGES" | "AWAITING_PAYMENT" | "PAYMENT_SUBMITTED" | "CONFIRMED"
	StagedOrderID string       `json:"staged_order_id,omitempty"`
	OrderStage    string       `json:"order_stage,omitempty"`
	ReceiptURL    string       `json:"receipt_url,omitempty"`
	StagedOrder   *MasterOrder `json:"staged_order,omitempty"`
}

// AIConversationOrder is one order seen in a guest's transcript.
type AIConversationOrder struct {
	OrderID          string  `json:"order_id"`
	WorkspaceID      string  `json:"workspace_id"`
	Total            float64 `json:"total"`
	Status           string  `json:"status"`
	OrderType        string  `json:"order_type,omitempty"`
	LinkedAt         int64   `json:"linked_at"`
	PaymentConfirmed bool    `json:"payment_confirmed,omitempty"`
	IsSuccessful     bool    `json:"is_successful"`
}

type AIMessage struct {
	ID                 string `json:"id"`
	Phone              string `json:"phone"`
	IsFromMe           bool   `json:"is_from_me"`
	Text               string `json:"text"`
	Timestamp          int64  `json:"timestamp"`
	MediaURL           string `json:"media_url,omitempty"`
	QuotedID           string `json:"quoted_id,omitempty"`
	QuotedText         string `json:"quoted_text,omitempty"`
	QuotedSender       string `json:"quoted_sender,omitempty"`
	MsgKeyJSON         string `json:"msg_key_json,omitempty"`
	ReactionsJSON      string `json:"reactions_json,omitempty"`
	IsStarred          bool   `json:"is_starred,omitempty"`
	IsPinned           bool   `json:"is_pinned,omitempty"`
	IsEdited           bool   `json:"is_edited,omitempty"`
	DeletedForEveryone bool   `json:"deleted_for_everyone,omitempty"`
	SourceRole         string `json:"source_role,omitempty"`
}

type AIIncomingRequest struct {
	SessionID string `json:"sessionId"`
	From      string `json:"from"`
	Name      string `json:"name"`
	Text      string `json:"text"`
	MessageID string `json:"messageId"`
	Timestamp int64  `json:"timestamp"`

	// PhoneNumber is the sender's real phone number, when WhatsApp provided it
	// alongside an "@lid" address. Empty when unknown.
	PhoneNumber  string   `json:"phoneNumber,omitempty"`
	Media        *AIMedia `json:"media,omitempty"`
	SyncOnly     bool     `json:"syncOnly,omitempty"`
	QuotedID     string   `json:"quotedId,omitempty"`
	QuotedText   string   `json:"quotedText,omitempty"`
	QuotedSender string   `json:"quotedSender,omitempty"`
	MsgKeyJSON   string   `json:"msgKeyJson,omitempty"`
}

type AIMedia struct {
	MimeType string `json:"mimetype"`
	Base64   string `json:"base64"`
	Filename string `json:"filename,omitempty"`
	Duration int    `json:"duration,omitempty"`
}

// AIOutgoingRequest is what the WhatsApp bridge posts after the agent, staff,
// or a linked phone / WhatsApp Web session sends an outgoing message, so the
// dashboard transcript stays complete.
type AIOutgoingRequest struct {
	SessionID    string   `json:"sessionId,omitempty"`
	To           string   `json:"to"`
	Text         string   `json:"text"`
	MessageID    string   `json:"messageId"`
	Timestamp    int64    `json:"timestamp"`
	Source       string   `json:"source"` // "staff" echoes are skipped
	PhoneNumber  string   `json:"phoneNumber,omitempty"`
	Media        *AIMedia `json:"media,omitempty"`
	QuotedID     string   `json:"quotedId,omitempty"`
	QuotedText   string   `json:"quotedText,omitempty"`
	QuotedSender string   `json:"quotedSender,omitempty"`
	MsgKeyJSON   string   `json:"msgKeyJson,omitempty"`
}
