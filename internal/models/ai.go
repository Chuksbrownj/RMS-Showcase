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

	RealPhone    string `json:"real_phone"`
	DisplayPhone string `json:"display_phone"`

	NeedsHandover  bool   `json:"needs_handover"`
	HandoverReason string `json:"handover_reason,omitempty"`
	HandoverAt     int64  `json:"handover_at,omitempty"`

	Orders []AIConversationOrder `json:"orders,omitempty"`

	SuccessfulOrders     []AIConversationOrder `json:"successful_orders,omitempty"`
	SuccessfulOrderCount int                   `json:"successful_order_count"`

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
