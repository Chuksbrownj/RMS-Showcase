package models

type AIConversation struct {
	Phone           string `json:"phone"`
	CustomerName    string `json:"customer_name"`
	HandlingState   string `json:"handling_state"`
	WorkspaceID     string `json:"workspace_id"`
	LinkedOrderID   string `json:"linked_order_id"`
	LastMessageText string `json:"last_message_text"`
	LastMessageAt   int64  `json:"last_message_at"`
	UpdatedAt       int64  `json:"updated_at"`
	JID             string `json:"jid"`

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
}

// AIConversationOrder is one order seen in a guest's transcript.
type AIConversationOrder struct {
	OrderID     string  `json:"order_id"`
	WorkspaceID string  `json:"workspace_id"`
	Total       float64 `json:"total"`
	Status      string  `json:"status"`
	LinkedAt    int64   `json:"linked_at"`
}

type AIMessage struct {
	ID        string `json:"id"`
	Phone     string `json:"phone"`
	IsFromMe  bool   `json:"is_from_me"`
	Text      string `json:"text"`
	Timestamp int64  `json:"timestamp"`
}

type AIIncomingRequest struct {
	SessionID string `json:"sessionId"`
	From      string `json:"from"`
	Name      string `json:"name"`
	Text      string `json:"text"`
	MessageID string `json:"messageId"`
	Timestamp int64  `json:"timestamp"`
}

// AIOutgoingRequest is what the WhatsApp bridge posts after the agent (or a
// staff send echo) went out over WhatsApp, so the dashboard transcript stays
// complete.
type AIOutgoingRequest struct {
	To        string `json:"to"`
	Text      string `json:"text"`
	MessageID string `json:"messageId"`
	Timestamp int64  `json:"timestamp"`
	Source    string `json:"source"` // "staff" echoes are skipped
}
