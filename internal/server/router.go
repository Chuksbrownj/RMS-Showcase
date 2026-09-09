package server

import (
	"time"

	fws "github.com/gofiber/contrib/websocket"
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/dashboard"
	"github.com/officialmsc/rms/internal/orders"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/transactions"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

func RegisterRoutes(app *fiber.App, sec *security.SecurityService, orderHandler *orders.Handler, wsHandler *wshub.Handler, authHandler *AuthHandler, inventoryHandler *InventoryHandler, staffHandler *StaffHandler, settingsHandler *SettingsHandler, txHandler *transactions.Handler, printerHandler *PrinterHandler, xprinterHandler *XprinterHandler, dashboardHandler *dashboard.Handler) {
	app.Get("/health", healthCheck)

	// Serve the frontend UI
	app.Static("/", "./frontend")

	app.Use("/ws", wsHandler.Upgrade)
	app.Get("/ws", fws.New(wsHandler.Handle))

	authGroup := app.Group("/api/v1/auth")
	authGroup.Post("/login", authHandler.Login)
	authGroup.Post("/mock-scan", authHandler.MockFingerprintScan)
	authGroup.Get("/staff-roster", authHandler.GetPublicStaffRoster)

	api := app.Group("/api/v1", middleware.Auth(sec), middleware.WorkspaceContext(), middleware.ScopeGuard())

	// POST /auth/override validates a manager/superadmin PIN and records an audit.
	// Brute-force protection lives inside AuthHandler (failure-only), so that a
	// VALID PIN is never rejected merely because the user made several
	// authorized requests within the window.
	api.Post("/auth/override", authHandler.VerifyPin)

	api.Post("/orders",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.CreateOrder,
	)
	api.Put("/orders/:orderID",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.AppendToOrder,
	)
	api.Post("/kitchen/print",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.PrintKitchen,
	)
	api.Get("/orders",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		orderHandler.ListOrders,
	)
	api.Get("/inventory",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		inventoryHandler.List,
	)
	api.Put("/inventory/:itemID",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		inventoryHandler.Upsert,
	)
	api.Delete("/inventory/:itemID",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		inventoryHandler.Delete,
	)
	api.Patch("/orders/:orderID/subtickets/:subTicketID/status",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleChefBartender, models.RoleKitchenStaff),
		orderHandler.UpdateSubTicketStatus,
	)
	api.Put("/orders/:orderID/cancel",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.CancelOrder,
	)
	api.Patch("/orders/:orderID/notes",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.UpdateOrderNotes,
	)

	// Transactions
	api.Post("/transactions",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		txHandler.CreateTransaction,
	)
	api.Get("/transactions",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		txHandler.ListTransactions,
	)
	api.Post("/transactions/:transactionID/refund",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		txHandler.RefundTransaction,
	)

	// Staff CRUD (Admin/Manager only)
	api.Get("/staff",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		staffHandler.List,
	)
	api.Post("/staff",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		staffHandler.Create,
	)
	api.Put("/staff/:userID",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		staffHandler.Update,
	)
	api.Delete("/staff/:userID",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		staffHandler.Delete,
	)

	// Settings
	api.Get("/settings", settingsHandler.GetSettings)
	api.Put("/settings", settingsHandler.UpdateSettings)

	// Silent Receipt Printing
	api.Post("/print/receipt",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.PrintReceipt,
	)

	// Workspace-routed raw ESC/POS relay (for network/wireless printers)
	api.Post("/print/raw",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.PrintRawBytes,
	)

	api.Get("/printers",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		printerHandler.ListPrinters,
	)
	api.Post("/printers/test",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.TestPrinter,
	)

	// Printer Discovery (USB, WiFi, Bluetooth, LAN)
	api.Get("/printers/discover",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.DiscoverPrinters,
	)
	api.Post("/printers/auto-configure",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.AutoConfigure,
	)
	api.Post("/printers/test-specific",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.TestPrintTo,
	)
	api.Get("/printers/config",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		printerHandler.ListPrintersConfig,
	)
	api.Post("/printers",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.CreatePrinter,
	)
	api.Patch("/printers/:id",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.UpdatePrinter,
	)
	api.Delete("/printers/:id",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.DeletePrinter,
	)

	// Xprinter XP-80T CLI print outlet
	api.Get("/printers/xprinter/status",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		xprinterHandler.Status,
	)
	api.Post("/printers/xprinter/test",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		xprinterHandler.Test,
	)
	api.Post("/printers/xprinter/print",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		xprinterHandler.Print,
	)

	// Super Admin Consolidated Dashboard
	api.Get("/dashboard/consolidated",
		middleware.RequireRole(models.RoleAdmin),
		dashboardHandler.GetConsolidatedDashboard,
	)
}

type healthResponse struct {
	Status    string `json:"status"`
	Timestamp string `json:"timestamp"`
}

func healthCheck(c *fiber.Ctx) error {
	return c.Status(fiber.StatusOK).JSON(healthResponse{
		Status:    "ok",
		Timestamp: time.Now().UTC().Format(time.RFC3339),
	})
}
