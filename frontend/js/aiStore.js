import { api } from './api.js';

// Which guest message each conversation has already had a read receipt sent
const lastReadTick = new Map();

export const aiStore = {
  async getConversations() {
    try {
      return await api.get('/ai/conversations');
    } catch (err) {
      if (err && err.status === 403) {
        err.forbidden = true;
        throw err;
      }
      console.error('Failed to get AI conversations:', err);
      return [];
    }
  },

  async searchMessages(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    try {
      const res = await api.get(`/ai/search?q=${encodeURIComponent(q)}`);
      return Array.isArray(res?.matches) ? res.matches : [];
    } catch (err) {
      if (err && err.status === 403) {
        err.forbidden = true;
        throw err;
      }
      console.warn('Failed to search AI messages:', err);
      return [];
    }
  },

  async getMessages(phone) {
    try {
      return await api.get(`/ai/conversations/${phone}/messages`);
    } catch (err) {
      if (err && err.status === 403) {
        err.forbidden = true;
        throw err;
      }
      console.error('Failed to get AI messages:', err);
      return [];
    }
  },

  async setHandlingState(phone, state) {
    try {
      return await api.post(`/ai/conversations/${phone}/state`, { state });
    } catch (err) {
      console.error('Failed to set handling state:', err);
      throw err;
    }
  },

  async acknowledgeHandover(phone) {
    try {
      return await api.post(`/ai/conversations/${phone}/handover/acknowledge`, {});
    } catch (err) {
      console.error('Failed to acknowledge handover:', err);
      throw err;
    }
  },

  async sendMessage(phone, text, media = null, options = {}) {
    try {
      const payload = { text };
      if (media) payload.media = media;
      if (options?.quoted_id) payload.quoted_id = options.quoted_id;
      if (options?.quoted_text) payload.quoted_text = options.quoted_text;
      if (options?.quoted_sender) payload.quoted_sender = options.quoted_sender;
      return await api.post(`/ai/conversations/${phone}/send`, payload);
    } catch (err) {
      console.error('Failed to send message:', err);
      throw err;
    }
  },

  async markConversationRead(phone, latestGuestMessageId = 'clear', force = false) {
    if (!phone || !latestGuestMessageId) return;
    const key = `${phone}:${latestGuestMessageId}`;
    if (!force && latestGuestMessageId !== 'clear' && lastReadTick.get(phone) === key) return;
    lastReadTick.set(phone, key);
    try {
      await api.post(`/ai/conversations/${phone}/read`, {});
    } catch (err) {
      lastReadTick.delete(phone);
      console.error('Failed to send read receipt:', err);
    }
  },

  async deleteMessage(phone, messageId, scope = 'me') {
    try {
      const qs = scope === 'everyone' ? '?scope=everyone' : '';
      return await api.delete(`/ai/conversations/${phone}/messages/${encodeURIComponent(messageId)}${qs}`);
    } catch (err) {
      console.error('Failed to delete message:', err);
      throw err;
    }
  },

  async reactMessage(phone, messageId, emoji, remove = false) {
    return await api.post(`/ai/conversations/${phone}/messages/${encodeURIComponent(messageId)}/react`, { emoji, remove });
  },

  async starMessage(phone, messageId, starred) {
    const body = starred === undefined ? {} : { starred: !!starred };
    return await api.post(`/ai/conversations/${phone}/messages/${encodeURIComponent(messageId)}/star`, body);
  },

  async pinMessage(phone, messageId, pinned) {
    const body = pinned === undefined ? {} : { pinned: !!pinned };
    return await api.post(`/ai/conversations/${phone}/messages/${encodeURIComponent(messageId)}/pin`, body);
  },

  async editMessage(phone, messageId, text) {
    return await api.post(`/ai/conversations/${phone}/messages/${encodeURIComponent(messageId)}/edit`, { text });
  },

  async forwardMessages(sourcePhone, messageIds, targets) {
    return await api.post('/ai/forward', {
      source_phone: sourcePhone,
      message_ids: messageIds,
      targets,
    });
  },

  async rejectCall(callId, from, phone = '', autoReply = '') {
    return await api.post('/ai/calls/reject', {
      call_id: callId,
      from,
      phone,
      auto_reply: autoReply,
    });
  },

  /** Clear an entire conversation transcript and its list entry. */
  async clearConversation(phone) {
    try {
      return await api.delete(`/ai/conversations/${phone}/messages`);
    } catch (err) {
      console.error('Failed to clear conversation:', err);
      throw err;
    }
  },

  async getSessionStatus(sessionId = 'default_restaurant_line') {
    try {
      const raw = await api.get(`/ai/sessions/${sessionId}/status`);
      // The Go proxy wraps the bridge payload in an array.
      return (Array.isArray(raw) && raw.length > 0) ? raw[0] : (raw || {});
    } catch (err) {
      console.warn('WhatsApp session status unavailable:', err && err.message);
      return null;
    }
  },

  async connectSession(sessionId = 'default_restaurant_line') {
    try {
      return await api.post(`/ai/sessions/${sessionId}/start`);
    } catch (err) {
      console.error('Failed to connect WhatsApp session:', err);
      throw err;
    }
  },

  async disconnectSession(sessionId = 'default_restaurant_line') {
    try {
      return await api.post(`/ai/sessions/${sessionId}/logout`);
    } catch (err) {
      console.error('Failed to disconnect WhatsApp session:', err);
      throw err;
    }
  },

  async addCharges(phone, extraCharges, options = {}) {
    try {
      const payload = { extra_charges: extraCharges };
      if (options && options.items && Array.isArray(options.items)) {
        payload.items = options.items;
      }
      if (options && options.orderId) {
        payload.order_id = options.orderId;
      }
      return await api.post(`/ai/conversations/${phone}/add-charges`, payload, options);
    } catch (err) {
      console.error('Failed to add charges to staged order:', err);
      throw err;
    }
  },

  async resendBill(phone, orderId = '') {
    try {
      const payload = orderId ? { order_id: orderId } : {};
      return await api.post(`/ai/conversations/${phone}/resend-bill`, payload);
    } catch (err) {
      console.error('Failed to resend bill:', err);
      throw err;
    }
  },

  async confirmPayment(phone, paymentMethod = '', orderId = '') {
    try {
      const payload = {};
      if (paymentMethod) payload.payment_method = paymentMethod;
      if (orderId) payload.order_id = orderId;
      return await api.post(`/ai/conversations/${phone}/confirm-payment`, payload);
    } catch (err) {
      console.error('Failed to confirm staged order payment:', err);
      throw err;
    }
  },

  async rejectPayment(phone, orderId = '') {
    try {
      const payload = orderId ? { order_id: orderId } : {};
      return await api.post(`/ai/conversations/${phone}/reject-payment`, payload);
    } catch (err) {
      console.error('Failed to reject staged order payment:', err);
      throw err;
    }
  },

  async markDelivered(phone) {
    try {
      return await api.post(`/ai/conversations/${phone}/delivered`, {});
    } catch (err) {
      console.error('Failed to mark delivery order delivered:', err);
      throw err;
    }
  },

  async sendRiderDetails(phone, name, riderPhone) {
    try {
      return await api.post(`/ai/conversations/${encodeURIComponent(phone)}/rider`, { name, phone: riderPhone }, { timeoutMs: 15000 });
    } catch (err) {
      console.error('Failed to send rider details:', err);
      throw err;
    }
  },

  async updateDeliveryAddress(phone, address, landmark = '', notify = false, customerName = '', customerPhone = '') {
    try {
      return await api.post(`/ai/conversations/${encodeURIComponent(phone)}/delivery-address`, {
        customer_name: customerName,
        customer_phone: customerPhone,
        address,
        landmark,
        notify
      }, { timeoutMs: 15000 });
    } catch (err) {
      console.error('Failed to update delivery address:', err);
      throw err;
    }
  }
};
