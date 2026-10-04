import { api } from './api.js';

export const aiStore = {
  async getConversations() {
    try {
      return await api.get('/ai/conversations');
    } catch (err) {
      console.error('Failed to get AI conversations:', err);
      return [];
    }
  },

  async getMessages(phone) {
    try {
      return await api.get(`/ai/conversations/${phone}/messages`);
    } catch (err) {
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

  async sendMessage(phone, text) {
    try {
      return await api.post(`/ai/conversations/${phone}/send`, { text });
    } catch (err) {
      console.error('Failed to send message:', err);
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
  }
};
