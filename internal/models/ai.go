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
