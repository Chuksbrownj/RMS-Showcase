import { api } from './api.js';

// Which guest message each conversation has already had a read receipt sent
// for. Lives here rather than in the screen so a re-render, or a second screen
// instance, cannot tick the same message twice.
const lastReadTick = new Map();

export const aiStore = {
  /**
   * List WhatsApp conversations.
   *
   * A 403 is re-thrown rather than swallowed. Reading customer conversations is
   * restricted to admin/manager/superadmin, and the assistant screen used to
   * treat a refusal as "no conversations": it showed an empty list and carried
   * on polling every three seconds, so a waiter who opened the screen filled
   * the server log with a 403 every three seconds for as long as they sat
   * there. The caller needs to know the difference between "no messages" and
   * "not allowed to see them".
   */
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

  /**
   * "I've got this one" — clears the handover flag once a member of staff has
   * picked the chat up. Without this the badge stays lit after the work is done
   * and staff learn to ignore it.
   */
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

  /**
   * Turn the guest's grey ticks blue, because a member of staff has opened
   * their chat.
   *
   * The bridge only ticks messages the *assistant* handles, on arrival. A
   * conversation a person has taken over is left alone on purpose — "read"
   * should mean someone actually looked, and the assistant reading it proves
   * nothing. This is that moment.
   *
   * Guarded by `lastReadTick`: the transcript reloads on a poll every few
   * seconds, and sending a fresh receipt each time would be pointless traffic to
   * WhatsApp for no visible gain. The guest's own message is the only thing that
   * can change the outcome, so that is what we remember.
   */
  async markConversationRead(phone, latestGuestMessageId = 'clear', force = false) {
    if (!phone || !latestGuestMessageId) return;
    const key = `${phone}:${latestGuestMessageId}`;
    if (!force && latestGuestMessageId !== 'clear' && lastReadTick.get(phone) === key) return;
    // Set before the request, not after: if the bridge is down, a retry on the
    // next poll would hammer a broken endpoint for as long as the tab is open.
    lastReadTick.set(phone, key);
    try {
      await api.post(`/ai/conversations/${phone}/read`, {});
    } catch (err) {
      lastReadTick.delete(phone);
      console.error('Failed to send read receipt:', err);
    }
  },

  /**
   * Remove one message from the POS transcript.
   *
   * This only clears it from the staff-facing transcript — the message remains
   * on the customer's phone, because WhatsApp "delete for everyone" is a
   * separate protocol this app does not perform.
   */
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
      // Polled every few seconds — warn once instead of throwing, so a bridge
      // restart does not fill the console with stack traces.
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

  /**
   * Manually disconnect the WhatsApp number (e.g. the restaurant changed
   * number). The bridge unlinks the device, clears the saved credentials so
   * the next connect shows a QR for the NEW number, and stops auto-starting
   * this session until someone connects again.
   */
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

  /**
   * Close a paid delivery order. Payment was recorded when staff confirmed it;
   * this only sets FULFILLED and removes the order from the active bill list.
   */
  async markDelivered(phone) {
    try {
      return await api.post(`/ai/conversations/${phone}/delivered`, {});
    } catch (err) {
      console.error('Failed to mark delivery order delivered:', err);
      throw err;
    }
  },

  /**
   * Tell the customer who is bringing the order, once payment is confirmed.
   * The rider is stored on the order so the floor can see who has it.
   */
  async sendRiderDetails(phone, name, riderPhone) {
    try {
      return await api.post(`/ai/conversations/${encodeURIComponent(phone)}/rider`, { name, phone: riderPhone }, { timeoutMs: 15000 });
    } catch (err) {
      console.error('Failed to send rider details:', err);
      throw err;
    }
  },

  /**
   * Correct the delivery address before the bill is paid. The order keeps its
   * number and items; only the dispatch label and notes change.
   */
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
