/**
 * notificationRouter.js
 * Centralized routing logic for deep-linking actionable notifications.
 */

window.NotificationRouter = {
    /**
     * Executes the appropriate action based on the notification's ActionContext and Type.
     * @param {Object} notif - The notification object.
     */
    route: function(notif) {
        if (!notif) return;
        console.log("[NotificationRouter] Routing to:", notif.actionContext, notif);

        switch (notif.type) {
            case "inventory":
                this.routeInventory(notif);
                break;
            case "order":
                this.routeOrder(notif);
                break;
            case "staff":
                this.routeStaff(notif);
                break;
            default:
                console.warn("[NotificationRouter] Unknown notification type:", notif.type);
        }
    },

    routeInventory: function(notif) {
        // Switch view to Inventory
        if (window.showView) {
            window.showView("inventory");
        }
        
        // Wait for view to render, then open restock modal
        setTimeout(() => {
            if (notif.actionContext === "open_restock_modal" && window.showRestockModal) {
                // Find item by targetId
                if (window.inventoryList) {
                    const item = window.inventoryList.find(i => i.item_id === notif.targetId);
                    if (item) {
                        window.showRestockModal(item.item_id, item.name);
                    }
                }
            }
        }, 300);
    },

    routeOrder: function(notif) {
        if (notif.actionContext === "view_pending_order") {
            // Do NOT hijack POS cart. Switch to Orders view and highlight.
            if (window.showView) {
                window.showView("orders");
            }
            setTimeout(() => {
                const orderCard = document.querySelector(`[data-order-id="${notif.targetId}"]`);
                if (orderCard) {
                    orderCard.scrollIntoView({ behavior: "smooth", block: "center" });
                    orderCard.classList.add("highlight-flash");
                    setTimeout(() => orderCard.classList.remove("highlight-flash"), 2000);
                }
            }, 500);

        } else if (notif.actionContext === "open_refund_modal") {
            // Kitchen rejection -> items are automatically refunded by the backend!
            // Just take them to the order to view it.
            if (window.showView) {
                window.showView("orders");
            }
            setTimeout(() => {
                const orderCard = document.querySelector(`[data-order-id="${notif.targetId}"]`);
                if (orderCard) {
                    orderCard.scrollIntoView({ behavior: "smooth", block: "center" });
                    orderCard.classList.add("highlight-flash");
                    setTimeout(() => orderCard.classList.remove("highlight-flash"), 2000);
                }
            }, 500);
        }
    },

    routeStaff: function(notif) {
        if (notif.actionContext === "view_overrides") {
            if (window.showView) {
                window.showView("staff");
            }
            // Switch to audit tab if exists
        }
    }
};
