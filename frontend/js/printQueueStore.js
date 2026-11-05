import { api } from './api.js?v=1';
import { ws } from './ws.js';


class PrintQueueStore {
  constructor() {
    this.jobs = [];
    this.subscribers = new Set();
    
    // Listen for real-time queue updates from the server
    ws.on('PRINT_JOB_QUEUED', (data) => {
      console.log('[PrintQueueStore] Received PRINT_JOB_QUEUED event:', data);
      if (typeof window.showToast === 'function') {
        window.showToast('Printer offline! Job queued in Transactions.', 'error', 2400, {
          workspace: data?.workspace_id || data?.workspace || ''
        });
      }
      this.fetchJobs().catch(() => {});
    });
  }

  subscribe(callback) {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  notify() {
    this.subscribers.forEach(cb => cb(this.jobs));
  }

  async fetchJobs() {
    try {
      const res = await api.get('/print/jobs');
      if (res && Array.isArray(res)) {
        this.jobs = res;
        this.notify();
      }
    } catch (e) {
      console.error('[PrintQueueStore] Failed to fetch jobs:', e);
    }
  }

  async resumeJob(id) {
    try {
      await api.post(`/print/jobs/${id}/resume`);
      await this.fetchJobs();
      return true;
    } catch (e) {
      console.error('[PrintQueueStore] Resume failed:', e);
      await this.fetchJobs(); // Refetch to get updated failure status
      throw e;
    }
  }

  async deleteJob(id) {
    try {
      await api.delete(`/print/jobs/${id}`);
      await this.fetchJobs();
      return true;
    } catch (e) {
      console.error('[PrintQueueStore] Delete failed:', e);
      throw e;
    }
  }

  /**
   * Clear all queued print jobs (called on wipe).
   */
  clearWorkspace(workspaceId) {
    this.jobs = [];
    this.notify();
  }
}

export const printQueueStore = new PrintQueueStore();

// Listen for wipe broadcasts
ws.on('ORDER_STATUS_CHANGED', (payload) => {
  if (payload && payload.action === 'WIPE') {
    printQueueStore.clearWorkspace(payload.workspace_id || 'ALL');
  }
});
ws.on('SETTINGS_UPDATED', (payload) => {
  if (payload && payload.action === 'WIPE') {
    printQueueStore.clearWorkspace(payload.workspace_id || 'ALL');
  }
});
