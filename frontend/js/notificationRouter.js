// notificationRouter.js

window.NotificationRouter = {
  route: function (notif) {
    if (!notif) return;
    console.log('[NotificationRouter] Routing:', notif.actionContext, notif);

    const ctx = notif.actionContext || '';
    const type = notif.type || '';

    // Dispatch by actionContext first (most specific), then by type.
    if (ctx === 'open_restock_modal' || type === 'inventory') {
      this._go('inventory');
      setTimeout(() => {
        if (notif.targetId && window.showRestockModal && window.inventoryList) {
          const item = window.inventoryList.find(i => i.item_id === notif.targetId);
          if (item) window.showRestockModal(item.item_id, item.name);
        }
      }, 350);

    } else if (ctx === 'open_cravey_orders') {
      this._go('pos');
      setTimeout(() => {
        if (typeof window.openCraveyOrdersModal === 'function') {
          window.openCraveyOrdersModal();
        }
      }, 250);

    } else if (ctx === 'view_kds') {
      this._go('kds');

    } else if (ctx === 'view_pending_order') {
      // New orders → go to KDS where staff acts on them
      this._go('kds');

    } else if (ctx === 'open_refund_modal') {
      // Kitchen rejection → POS has the payment context
      this._go('kds');

    } else if (ctx === 'view_transactions') {
      this._go('transactions');

    } else if (ctx === 'view_staff' || ctx === 'view_overrides' || type === 'staff') {
      this._go('staff');

    } else if (ctx === 'view_tables' || type === 'table') {
      this._go('tables');

    } else if (ctx === 'view_printer' || type === 'printer') {
      this._go('settings');

    } else if (type === 'order') {
      this._go('kds');

    } else if (type === 'transaction') {
      this._go('transactions');

    } else {
      console.warn('[NotificationRouter] No route for:', ctx, type);
    }
  },

  _go: function (route) {
    if (typeof window.navigate === 'function') {
      window.navigate(route);
    } else {
      // Fallback: set hash manually
      window.location.hash = `#/${route}`;
    }
  }
};
