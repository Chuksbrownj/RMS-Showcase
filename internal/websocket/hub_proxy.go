package websocket

// RegisterProxyPrinters stores the proxy printers in the hub.
func (h *Hub) RegisterProxyPrinters(clientID string, payload interface{}) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.proxyPrinters == nil {
		h.proxyPrinters = make(map[string]interface{})
	}
	h.proxyPrinters[clientID] = payload
}

func (h *Hub) GetProxyPrinters() []interface{} {
	h.mu.RLock()
	defer h.mu.RUnlock()
	var list []interface{}
	for _, p := range h.proxyPrinters {
		list = append(list, p)
	}
	return list
}

func (h *Hub) RemoveProxyPrinters(clientID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.proxyPrinters != nil {
		delete(h.proxyPrinters, clientID)
	}
}

func (h *Hub) HasProxyClient(clientID string) bool {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for c := range h.clients {
		if c.Type == ClientTunnelProxy && c.TargetID == clientID {
			return true
		}
	}
	return false
}
