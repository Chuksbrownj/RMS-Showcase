package server

import (
	"time"

	fws "github.com/gofiber/contrib/websocket"
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/orders"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/transactions"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

func RegisterRoutes(app *fiber.App, sec *security.SecurityService, orderHandler *orders.Handler, wsHandler *wshub.Handler, authHandler *AuthHandler, inventoryHandler *InventoryHandler, staffHandler *StaffHandler, settingsHandler *SettingsHandler, txHandler *transactions.Handler) {
	app.Get("/health", healthCheck)

	// Serve the frontend UI
	app.Static("/", "./frontend")

	app.Use("/ws", wsHandler.Upgrade)
	app.Get("/ws", fws.New(wsHandler.Handle))

	authGroup := app.Group("/api/v1/auth")
	authGroup.Post("/login", authHandler.Login)
	authGroup.Post("/mock-scan", authHandler.MockFingerprintScan)

	api := app.Group("/api/v1", middleware.Auth(sec))

	api.Post("/orders",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter),
		orderHandler.CreateOrder,
	)
	api.Post("/kitchen/print",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter),
		orderHandler.PrintKitchen,
	)
	api.Get("/orders",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		orderHandler.ListOrders,
	)
	api.Get("/inventory",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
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
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleChefBartender),
		orderHandler.UpdateSubTicketStatus,
	)
	api.Put("/orders/:orderID/cancel",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter),
		orderHandler.CancelOrder,
	)

	// Transactions
	api.Post("/transactions",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter),
		txHandler.CreateTransaction,
	)
	api.Get("/transactions",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		txHandler.ListTransactions,
	)

	// Staff CRUD (Admin/Manager only)
	api.Get("/staff",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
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
