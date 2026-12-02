package server

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"net/http"
	"strings"
	"time"

	fws "github.com/gofiber/contrib/websocket"
	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/filesystem"

	"github.com/officialmsc/rms/frontend"
	"github.com/officialmsc/rms/internal/ai"
	"github.com/officialmsc/rms/internal/attendance"
	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/cfdmedia"
	"github.com/officialmsc/rms/internal/cloudflared"
	"github.com/officialmsc/rms/internal/cravey"
	"github.com/officialmsc/rms/internal/dashboard"
	"github.com/officialmsc/rms/internal/license"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/models"
	"github.com/officialmsc/rms/internal/orders"
	"github.com/officialmsc/rms/internal/poledisplay"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/transactions"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

func RegisterRoutes(app *fiber.App, sec *security.SecurityService, orderHandler *orders.Handler, wsHandler *wshub.Handler, authHandler *AuthHandler, inventoryHandler *InventoryHandler, staffHandler *StaffHandler, settingsHandler *SettingsHandler, txHandler *transactions.Handler, printerHandler *PrinterHandler, xprinterHandler *XprinterHandler, dashboardHandler *dashboard.Handler, biometricHandler *biometrics.Handler, attendanceHandler *attendance.Handler, tunnelHandler *TunnelHandler, notificationHandler *NotificationHandler, tableHandler *TableHandler, cfSup *cloudflared.Supervisor, diagnosticHandler *DiagnosticHandler, aiHandler *ai.AIHandler, licenseHandler *license.Handler, licenseSvc *license.Service, craveyHandler *cravey.Handler) {
	app.Get("/health", healthCheck)
	app.Get("/api/v1/public/settings", settingsHandler.GetSettings)

	// Explicitly serve PWA assets to bypass any filesystem or middleware quirks
	servePWAAsset := func(filename, contentType string) fiber.Handler {
		return func(c *fiber.Ctx) error {
			file, err := frontend.FS.ReadFile(filename)
			if err != nil {
				return c.SendStatus(fiber.StatusNotFound)
			}
			c.Set("Content-Type", contentType)
			c.Set("Cache-Control", "no-cache, no-store, must-revalidate")
			return c.Send(file)
		}
	}

	app.Get("/manifest.json", servePWAAsset("manifest.json", "application/manifest+json"))
	app.Get("/sw.js", servePWAAsset("sw.js", "application/javascript"))
	app.Get("/favicon.ico", servePWAAsset("favicon.ico", "image/x-icon"))
	app.Get("/icon-192.png", servePWAAsset("icon-192.png", "image/png"))
	app.Get("/icon-512.png", servePWAAsset("icon-512.png", "image/png"))

	h := sha256.New()
	_ = fs.WalkDir(frontend.FS, ".", func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			if data, err := frontend.FS.ReadFile(path); err == nil {
				h.Write(data)
			}
		}
		return nil
	})
	appVersion := fmt.Sprintf("%x", h.Sum(nil))[:16]

	app.Get("/api/v1/ui/version", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{
			"version": appVersion,
			"status":  "ok",
		})
	})

	app.Get("/api/v1/ui/bundle", func(c *fiber.Ctx) error {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		err := fs.WalkDir(frontend.FS, ".", func(path string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			data, err := frontend.FS.ReadFile(path)
			if err != nil {
				return err
			}
			w, err := zw.Create(path)
			if err != nil {
				return err
			}
			_, err = w.Write(data)
			return err
		})
		if err != nil {
			return c.Status(fiber.StatusInternalServerError).SendString(err.Error())
		}
		if err := zw.Close(); err != nil {
			return c.Status(fiber.StatusInternalServerError).SendString(err.Error())
		}
		c.Set("Content-Type", "application/zip")
		c.Set("Content-Disposition", `attachment; filename="rms-ui-bundle.zip"`)
		return c.Send(buf.Bytes())
	})
	serveIndex := func(c *fiber.Ctx) error {
		file, err := frontend.FS.ReadFile("index.html")
		if err != nil {
			return c.SendStatus(fiber.StatusNotFound)
		}

		html := string(file)
		// Inject cache-buster into main assets
		html = strings.ReplaceAll(html, `src="js/main.js"`, `src="js/main.js?v=`+appVersion+`"`)
		html = strings.ReplaceAll(html, `href="/css/tokens.css"`, `href="/css/tokens.css?v=`+appVersion+`"`)
		html = strings.ReplaceAll(html, `href="/css/base.css"`, `href="/css/base.css?v=`+appVersion+`"`)
		html = strings.ReplaceAll(html, `href="/css/components.css"`, `href="/css/components.css?v=`+appVersion+`"`)
		html = strings.ReplaceAll(html, `href="/css/layout.css"`, `href="/css/layout.css?v=`+appVersion+`"`)
		html = strings.ReplaceAll(html, `src="/js/boot.js"`, `src="/js/boot.js?v=`+appVersion+`"`)
		html = strings.ReplaceAll(html, `src="/js/notificationRouter.js"`, `src="/js/notificationRouter.js?v=`+appVersion+`"`)

		c.Set("Content-Type", "text/html; charset=utf-8")
		c.Set("Cache-Control", "no-cache, no-store, must-revalidate")
		return c.SendString(html)
	}

	app.Get("/", serveIndex)
	app.Get("/index.html", serveIndex)

	// Never let the browser/WebView2 HTTP cache keep a stale JS/CSS module: the
	// embedded filesystem handler below sends no Cache-Control of its own, so a
	// rebuilt binary could otherwise keep serving old ES modules from disk cache.
	app.Use("/", func(c *fiber.Ctx) error {
		p := c.Path()
		if !strings.HasPrefix(p, "/api/") && !strings.HasPrefix(p, "/ws") {
			c.Set("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
			c.Set("Pragma", "no-cache")
			c.Set("Expires", "0")
		}
		return c.Next()
	})

	// Locally uploaded CFD pictures and clips.
	// Mounted before embedded frontend FS so CFD requests bypass index.html routing.
	mediaMount := "/media/cfd"
	mediaFiles := mediaStatic(cfdmedia.Root(), mediaMount)
	app.Get(mediaMount+"/*", mediaFiles)
	app.Head(mediaMount+"/*", mediaFiles)

	receiptsMount := "/media/receipts"
	receiptFiles := mediaStatic("media/receipts", receiptsMount)
	app.Get(receiptsMount+"/*", receiptFiles)
	app.Head(receiptsMount+"/*", receiptFiles)

	menuMount := "/media/menu"
	menuFiles := mediaStatic(ai.MenuFlyersRoot(), menuMount)
	app.Get(menuMount+"/*", menuFiles)
	app.Head(menuMount+"/*", menuFiles)

	// Serve the frontend UI from the embedded filesystem — skip for /api/*, /ws, and /media/*
	app.Use("/", filesystem.New(filesystem.Config{
		Root:   http.FS(frontend.FS),
		MaxAge: 0, // Let the Service Worker handle caching; prevent HTTP cache from serving stale assets
		Next: func(c *fiber.Ctx) bool {
			p := c.Path()
			return strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/ws") || strings.HasPrefix(p, "/media/")
		},
	}))

	app.Use("/ws", wsHandler.Upgrade)
	app.Get("/ws", fws.New(wsHandler.Handle))

	// License Management Endpoints (Public status & activation)
	licenseGroup := app.Group("/api/v1/license")
	licenseGroup.Get("/status", licenseHandler.GetStatus)
	licenseGroup.Post("/activate", licenseHandler.Activate)

	app.Get("/api/v1/health", func(c *fiber.Ctx) error {
		return c.JSON(fiber.Map{"status": "ok", "time": time.Now().Unix()})
	})

	// Hardware Pole Rear Display endpoint (accessible same-origin by POS & smart client)
	handleDisplayPrice := func(c *fiber.Ctx) error {
		price := strings.TrimSpace(c.Query("price"))
		if price == "" {
			var body struct {
				Price string `json:"price"`
			}
			if err := c.BodyParser(&body); err == nil && body.Price != "" {
				price = strings.TrimSpace(body.Price)
			} else {
				price = strings.TrimSpace(string(c.Body()))
			}
		}
		if price != "" {
			// Coalesced, non-blocking: rapid cart taps must never spawn a
			// concurrent driver process per request.
			poledisplay.QueueHardwarePrice(price)
		}
		return c.JSON(fiber.Map{"status": "ok", "price": price})
	}
	app.Get("/display", handleDisplayPrice)
	app.Post("/display", handleDisplayPrice)
	app.Get("/api/v1/display", handleDisplayPrice)
	app.Post("/api/v1/display", handleDisplayPrice)

	// Hardware & Printers status (accessible by all roles, loopback, and header polling)
	app.Get("/api/v1/printers/status", middleware.OptionalAuth(sec), printerHandler.GetPrintersStatus)

	authGroup := app.Group("/api/v1/auth")
	authGroup.Post("/login", authHandler.Login)
	authGroup.Post("/login/biometric", authHandler.LoginBiometric)
	authGroup.Get("/staff-roster", authHandler.GetPublicStaffRoster)
	authGroup.Post("/switch-workspace", middleware.Auth(sec), middleware.WorkspaceContext(), middleware.ScopeGuard(), authHandler.SwitchWorkspace)
	authGroup.Post("/refresh", middleware.Auth(sec), authHandler.RefreshSession)

	// Biometrics & Attendance
	app.Get("/api/v1/biometrics/templates", biometricHandler.Templates)
	app.Post("/api/v1/biometrics/identify", middleware.OptionalAuth(sec), biometricHandler.Identify)
	biometricsGroup := app.Group("/api/v1/biometrics", middleware.Auth(sec))
	biometricsGroup.Post("/enroll/:id", middleware.RequireRole(models.RoleAdmin, models.RoleSuperadmin, models.RoleManager), biometricHandler.Enroll)
	biometricsGroup.Delete("/enroll/:id", middleware.RequireRole(models.RoleAdmin, models.RoleSuperadmin, models.RoleManager), biometricHandler.Unenroll)

	timeGroup := app.Group("/api/v1/time")
	timeGroup.Post("/clock-in", middleware.Auth(sec), attendanceHandler.ClockIn)
	timeGroup.Post("/clock-out", middleware.Auth(sec), attendanceHandler.ClockOut)
	timeGroup.Post("/clock-in-biometric", attendanceHandler.ClockInBiometric) // This one handles hardware so it might not need standard JWT auth until after
	timeGroup.Post("/override-reentry", middleware.Auth(sec), middleware.RequireRole(models.RoleSuperadmin), attendanceHandler.ResumeShiftOverride)
	timeGroup.Post("/clock-in-override", middleware.OptionalAuth(sec), attendanceHandler.ClockInOverride)
	timeGroup.Post("/clock-out-override", middleware.OptionalAuth(sec), attendanceHandler.ClockOutOverride)

	aiGuard := func(c *fiber.Ctx) error {
		if c.Locals("user_role") == string(models.RoleAIAssistant) {
			if !settingsHandler.IsAIEnabled() {
				return fiber.NewError(fiber.StatusForbidden, "AI Assistant has been temporarily disabled by staff")
			}
		}
		return c.Next()
	}

	api := app.Group("/api/v1", middleware.LicenseGuard(licenseSvc), middleware.Auth(sec), aiGuard, middleware.WorkspaceContext(), middleware.ScopeGuard(), middleware.RequireActiveShift(authHandler.GetDB()))

	// POST /auth/override validates a manager/superadmin PIN and records an audit.
	// Brute-force protection lives inside AuthHandler (failure-only), so that a
	// VALID PIN is never rejected merely because the user made several
	// authorized requests within the window.
	api.Post("/auth/override", authHandler.VerifyPin)

	// Notifications
	api.Get("/notifications/unread", notificationHandler.ListUnread)
	api.Put("/notifications/:id/read", notificationHandler.MarkRead)

	// System
	api.Post("/system/launch-cfd", settingsHandler.LaunchCFD)

	// Orders
	api.Post("/orders",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleAIAssistant),
		orderHandler.CreateOrder,
	)
	api.Post("/orders/:orderID/append",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.AppendToOrder,
	)
	api.Get("/orders/active",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		orderHandler.GetActiveOrders,
	)
	api.Put("/orders/:orderID/items",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.UpdateOrderItems,
	)
	api.Post("/kitchen/print",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.PrintKitchen,
	)
	api.Post("/grill/print",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.PrintGrill,
	)
	api.Get("/orders/:orderID",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff, models.RoleAIAssistant),
		orderHandler.GetOrder,
	)
	api.Get("/orders",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		orderHandler.ListOrders,
	)

	// AI Management Routes
	if aiHandler != nil && orderHandler != nil {
		aiHandler.SetOrderBridge(orderHandler)
	}
	aiGroup := api.Group("/ai")
	aiGroup.Post("/conversations/:phone/add-charges", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.AddStagedOrderCharges)
	aiGroup.Post("/conversations/:phone/resend-bill", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.ResendStagedBill)
	aiGroup.Post("/conversations/:phone/confirm-payment", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.ConfirmStagedOrderPayment)
	aiGroup.Post("/conversations/:phone/reject-payment", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.RejectStagedOrderPayment)
	aiGroup.Post("/conversations/:phone/delivered", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.MarkStagedOrderDelivered)
	aiGroup.Post("/conversations/:phone/delivery-address", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.UpdateStagedDeliveryAddress)
	aiGroup.Post("/conversations/:phone/rider", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.SendRiderDetails)
	aiGroup.Post("/incoming", aiHandler.HandleIncomingMessage) // Used by Baileys bridge
	aiGroup.Post("/outgoing", aiHandler.RecordOutgoing)        // Used by Baileys bridge
	aiGroup.Post("/message-event", aiHandler.HandleMessageEvent)
	aiGroup.Post("/call-event", aiHandler.HandleCallEvent)
	aiGroup.Post("/bridge-log", aiHandler.BridgeLog) // Bridge diagnostics -> rms_server.log
	aiGroup.Get("/unanswered-catchup", aiHandler.GetUnansweredCatchup)
	aiGroup.Get("/menu-segments", inventoryHandler.GetAIMenuSegments)
	aiGroup.Get("/menu-availability", middleware.RequireRole(models.RoleSuperadmin), inventoryHandler.GetAIMenuAvailability)
	aiGroup.Put("/menu-availability/bulk", middleware.RequireRole(models.RoleSuperadmin), inventoryHandler.BulkSetAIMenuAvailability)
	aiGroup.Put("/menu-availability/:itemID", middleware.RequireRole(models.RoleSuperadmin), inventoryHandler.SetAIMenuAvailability)
	aiGroup.Get("/menu-flyers/bundle", aiHandler.GetMenuFlyersBundleHandler)
	aiGroup.Get("/menu-flyers", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.ListMenuFlyersHandler)
	aiGroup.Post("/menu-flyers", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin), aiHandler.UploadMenuFlyersHandler)
	aiGroup.Delete("/menu-flyers/:name", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin), aiHandler.DeleteMenuFlyerHandler)
	aiGroup.Post("/forward", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.ForwardMessages)
	aiGroup.Post("/calls/reject", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.RejectCall)
	aiGroup.Get("/conversations", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.GetConversations)
	aiGroup.Get("/search", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.SearchMessages)
	aiGroup.Get("/z-report-summary", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.GetZReportSummary)
	aiGroup.Get("/conversations/:phone/messages", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.GetMessages)
	aiGroup.Post("/conversations/:phone/state", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.SetHandlingState)
	aiGroup.Post("/conversations/:phone/handover", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.RaiseHandover)
	aiGroup.Post("/conversations/:phone/handover/acknowledge", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.ClearHandover)
	// Consulted by the bridge before anything leaves the device. Deliberately
	// not role-gated: the bridge authenticates with the agent placeholder
	// credential, and the answer is only ever "may we send", which reveals
	// nothing a holder of the phone number could not read from the transcript
	// they are already being sent.
	aiGroup.Get("/conversations/:phone/guard", aiHandler.NudgeGuard)
	aiGroup.Post("/conversations/:phone/read", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.MarkConversationRead)
	aiGroup.Post("/conversations/:phone/send", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.SendMessage)
	aiGroup.Post("/conversations/:phone/messages/:messageID/react", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.ReactMessage)
	aiGroup.Post("/conversations/:phone/messages/:messageID/star", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.StarMessage)
	aiGroup.Post("/conversations/:phone/messages/:messageID/pin", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.PinMessage)
	aiGroup.Post("/conversations/:phone/messages/:messageID/edit", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.EditMessage)
	aiGroup.Delete("/conversations/:phone/messages/:messageID", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.DeleteMessage)
	aiGroup.Delete("/conversations/:phone/messages", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.ClearConversation)
	aiGroup.Get("/sessions/:id/status", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.GetSessionStatus)
	aiGroup.Post("/sessions/:id/start", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.StartSession)
	aiGroup.Post("/sessions/:id/logout", middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleSuperadmin, models.RoleAIAssistant), aiHandler.LogoutSession)

	api.Get("/inventory",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff, models.RoleAIAssistant),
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
	api.Post("/inventory/spoilage",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff),
		inventoryHandler.RecordSpoilage,
	)
	api.Patch("/orders/:orderID/subtickets/:subTicketID/status",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleChefBartender, models.RoleKitchenStaff),
		orderHandler.UpdateSubTicketStatus,
	)
	api.Put("/orders/:orderID/cancel",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleAIAssistant),
		orderHandler.CancelOrder,
	)
	api.Post("/orders/:orderID/fulfill",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleAIAssistant),
		orderHandler.FulfillOrder,
	)
	api.Patch("/orders/:orderID/transfer",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff),
		orderHandler.TransferOrder,
	)
	api.Post("/orders/:orderID/print",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		orderHandler.RetryPrint,
	)
	// Kitchen notes. The POS notepad uses PATCH; the WhatsApp AI agent's
	// add_kitchen_notes tool uses POST on the same path, so both verbs are
	// registered — with only PATCH the agent's call 405s and the instruction
	// (an allergy, "no onions") is silently dropped.
	api.Patch("/orders/:orderID/notes",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleAIAssistant),
		orderHandler.UpdateOrderNotes,
	)
	api.Post("/orders/:orderID/notes",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleAIAssistant),
		orderHandler.UpdateOrderNotes,
	)
	api.Post("/orders/:orderID/commit-inventory",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff),
		orderHandler.CommitInventory,
	)
	api.Get("/reports/unpaid-orders",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		orderHandler.GetUnpaidOrdersReport,
	)

	// Tables
	api.Get("/tables",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff),
		tableHandler.GetTables,
	)
	api.Patch("/tables/:id",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff),
		tableHandler.UpdateTableStatus,
	)
	api.Put("/tables/layout",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff),
		tableHandler.UpdateTableLayout,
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
	api.Get("/transactions/export",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		txHandler.ExportTransactions,
	)
	api.Post("/transactions/:transactionID/refund",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		txHandler.RefundTransaction,
	)

	// Recorded lateness for the Salary & Lateness tab. Registered on `api` so it
	// inherits the same Auth + WorkspaceContext + ScopeGuard chain as /staff,
	// which is what scopes the rows to Restaurant or Bar & Grill.
	api.Get("/time/lateness", attendanceHandler.Lateness)
	api.Delete("/time/lateness/:shiftID",
		middleware.RequireRole(models.RoleAdmin, models.RoleSuperadmin),
		attendanceHandler.DeleteLatenessShift,
	)
	api.Delete("/time/lateness",
		middleware.RequireRole(models.RoleAdmin, models.RoleSuperadmin),
		attendanceHandler.DeleteLatenessPeriod,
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
	api.Post("/settings/ai-toggle", settingsHandler.ToggleAI)
	api.Get("/settings/cloud-sync", settingsHandler.GetCloudSyncStatus)
	api.Post("/settings/cloud-sync", settingsHandler.SetCloudSyncStatus)
	api.Post("/settings/sync-now", settingsHandler.TriggerSyncNow)

	// CFD media library — upload / list / delete the pictures and clips the
	// customer-facing display plays.
	mediaHandler := NewCFDMediaHandler()
	api.Get("/cfd/media", mediaHandler.List)
	api.Post("/cfd/media", mediaHandler.Upload)
	api.Delete("/cfd/media/:name", mediaHandler.Delete)

	// Silent Receipt Printing
	api.Post("/print/receipt",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.PrintReceipt,
	)

	// Generate ESC/POS bytes for frontend WebSerial printing
	api.Post("/print/generate",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.GenerateReceiptBytes,
	)

	// Workspace-routed raw ESC/POS relay (for network/wireless printers)
	api.Post("/print/raw",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.PrintRawBytes,
	)

	api.Get("/printers",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff, models.RoleAIAssistant),
		printerHandler.ListPrinters,
	)
	api.Post("/printers/test",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff, models.RoleAIAssistant),
		printerHandler.TestPrinter,
	)

	// Printer Discovery (USB, WiFi, Bluetooth, LAN)
	api.Get("/printers/discover",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.DiscoverPrinters,
	)

	api.Get("/hardware/proxies",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.ListProxyClients,
	)
	api.Delete("/hardware/proxies/:id",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		printerHandler.DeleteProxyClient,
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
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender, models.RoleKitchenStaff, models.RoleAIAssistant),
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

	// Print Queue
	api.Get("/print/jobs",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.ListPrintJobs,
	)
	api.Post("/print/jobs/:id/resume",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.ResumePrintJob,
	)
	api.Delete("/print/jobs/:id",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager, models.RoleWaiter, models.RoleRestaurantStaff, models.RoleBarGrillStaff, models.RoleChefBartender),
		printerHandler.DeletePrintJob,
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

	// Audit Logs / Overrides (Superadmin + Admin/Manager)
	api.Get("/overrides",
		dashboardHandler.GetOverrides,
	)
	api.Post("/audit/log",
		dashboardHandler.LogAuditAction,
	)
	api.Delete("/audit/logs",
		middleware.RequireRole(models.RoleSuperadmin, models.RoleAdmin, models.RoleManager),
		dashboardHandler.ClearAuditLogs,
	)
	api.Get("/audit/shift/current",
		dashboardHandler.GetCurrentShiftState,
	)
	api.Post("/audit/shift/float",
		dashboardHandler.SetOpeningFloat,
	)
	api.Post("/audit/z-report",
		dashboardHandler.SaveZReport,
	)
	api.Get("/audit/z-reports",
		dashboardHandler.ListZReports,
	)
	api.Delete("/audit/z-reports/:id",
		middleware.RequireRole(models.RoleSuperadmin, models.RoleAdmin, models.RoleManager),
		dashboardHandler.DeleteZReport,
	)

	// Danger Zone / Diagnostics
	api.Post("/diagnostics/factory-reset", diagnosticHandler.FactoryReset)
	api.Post("/diagnostics/purge-ghosts", diagnosticHandler.PurgeGhosts)

	// Peer tunnel status & control
	api.Get("/tunnel/status",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		tunnelHandler.Status,
	)
	api.Post("/tunnel/restart",
		middleware.RequireRole(models.RoleAdmin, models.RoleManager),
		tunnelHandler.Restart,
	)

	// Cloudflare Quick Tunnel URL
	api.Get("/tunnel/quick", func(c *fiber.Ctx) error {
		url := ""
		if cfSup != nil {
			url = cfSup.GetURL()
		}
		return c.JSON(fiber.Map{"url": url})
	})

	// Cravey Customer App Integration
	if craveyHandler != nil {
		craveyGroup := api.Group("/cravey")
		craveyStaffRoles := middleware.RequireRole(
			models.RoleAdmin,
			models.RoleManager,
			models.RoleSuperadmin,
			models.RoleWaiter,
			models.RoleRestaurantStaff,
			models.RoleBarGrillStaff,
			models.RoleChefBartender,
		)
		craveyAdminRoles := middleware.RequireRole(
			models.RoleAdmin,
			models.RoleManager,
			models.RoleSuperadmin,
		)
		craveyGroup.Get("/menu", craveyStaffRoles, craveyHandler.GetMenu)
		craveyGroup.Get("/orders", craveyStaffRoles, craveyHandler.ListOrders)
		craveyGroup.Post("/sync-now", craveyStaffRoles, craveyHandler.SyncNow)
		craveyGroup.Post("/orders/:id/charges", craveyStaffRoles, craveyHandler.AddCharges)
		craveyGroup.Post("/orders/:id/confirm-payment", craveyStaffRoles, craveyHandler.ConfirmPayment)
		craveyGroup.Post("/orders/:id/reject-payment", craveyStaffRoles, craveyHandler.RejectPayment)
		craveyGroup.Post("/orders/:id/rider", craveyStaffRoles, craveyHandler.AssignRider)
		craveyGroup.Post("/orders/:id/status", craveyStaffRoles, craveyHandler.UpdateStatus)
		craveyGroup.Post("/orders/:id/delivered", craveyStaffRoles, craveyHandler.MarkDelivered)
		craveyGroup.Get("/config", craveyAdminRoles, craveyHandler.GetConfig)
		craveyGroup.Put("/config", craveyAdminRoles, craveyHandler.UpdateConfig)
	}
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
