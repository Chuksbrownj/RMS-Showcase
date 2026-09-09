/**
 * notepadDialog.js — Table Notepad Modal for Phase 3
 * Allows waiters to type/edit a note for a table's open order.
 * Validates that an order actually exists before attempting to save to the database.
 */

import { updateOrderNotes } from '../api.js';
import { showToast } from '../main.js';
import { posStore } from '../posStore.js';

class NotepadDialog {
  constructor() {
    this.el = document.createElement('div');
    this.el.id = 'pos-notepad-modal';
    this.el.className = 'modal-overlay hidden';
    this.el.style.display = 'none';
    this.el.style.zIndex = '9999';
    
    this.el.innerHTML = `
      <div class="modal-content" style="max-width:500px; padding:24px;">
        <div class="modal-header" style="margin-bottom:16px;">
          <h2 class="text-headline-sm" style="margin:0;">Table Notepad</h2>
          <button class="btn-icon" id="notepad-close"><span class="material-symbols-outlined">close</span></button>
        </div>
        <div class="modal-body">
          <p class="text-label-md text-on-surface-variant" style="margin-bottom:12px;">Add notes or special instructions for this order. (Visible to kitchen/staff)</p>
          <textarea id="notepad-input" rows="5" class="input" style="width:100%; border-radius:8px; padding:12px; resize:none;" placeholder="E.g., VIP guests, allergy warnings, etc."></textarea>
          
          <div style="display:flex; justify-content:flex-end; gap:12px; margin-top:20px;">
            <button class="btn btn-secondary" id="notepad-cancel">Cancel</button>
            <button class="btn btn-primary" id="notepad-save">Save Note</button>
          </div>
        </div>
      </div>
    `;
    
    document.body.appendChild(this.el);
    this.bindEvents();
    
    this.currentOrderId = null;
    this.currentTableId = null;
  }

  bindEvents() {
    this.el.querySelector('#notepad-close').addEventListener('click', () => this.close());
    this.el.querySelector('#notepad-cancel').addEventListener('click', () => this.close());
    
    this.el.querySelector('#notepad-save').addEventListener('click', async () => {
      const notes = this.el.querySelector('#notepad-input').value;
      const saveBtn = this.el.querySelector('#notepad-save');
      
      // If there's no orderId, we cannot persist it to the DB yet.
      if (!this.currentOrderId) {
        showToast('Please add at least one item and send to kitchen before saving a note.', 'warning');
        return;
      }
      
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving...';
      
      try {
        await updateOrderNotes(this.currentOrderId, notes);
        showToast('Notes saved successfully', 'success');
        
        // Update local POS store if the tab is open
        if (this.currentTableId) {
          const settleData = posStore.getSettleData(this.currentTableId);
          if (settleData) {
            settleData.notes = notes;
            // Update openTabs in posStore manually since there is no native method
            const tab = posStore.state.openTabs[this.currentTableId];
            if (tab) {
              tab.notes = notes;
              posStore.persistState();
            }
          }
        }
        
        this.close();
      } catch (err) {
        console.error('Failed to save notes:', err);
        showToast('Failed to save notes', 'error');
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Note';
      }
    });
  }

  /**
   * Opens the notepad dialog for a specific order
   * @param {string} orderId - The database order ID
   * @param {string} existingNotes - The current notes to display
   * @param {string} tableId - The table number (for local state sync)
   */
  open(orderId, existingNotes = '', tableId = null) {
    this.currentOrderId = orderId;
    this.currentTableId = tableId;
    
    const input = this.el.querySelector('#notepad-input');
    input.value = existingNotes || '';
    
    this.el.style.display = 'flex';
    this.el.classList.remove('hidden');
    
    setTimeout(() => {
      input.focus();
    }, 100);
  }

  close() {
    this.el.style.display = 'none';
    this.el.classList.add('hidden');
    this.currentOrderId = null;
    this.currentTableId = null;
  }
}

export const notepadDialog = new NotepadDialog();
