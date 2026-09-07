package main

import (
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/config"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/dashboard"
	"github.com/officialmsc/rms/internal/diagnostic"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/orders"
	"github.com/officialmsc/rms/internal/transactions"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/server"
	"github.com/officialmsc/rms/internal/hardware/biometrics"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

func main() {
	cfg := config.Load()
	if err := cfg.Validate(); err != nil {
		log.Fatalf("[RMS] Invalid configuration: %v", err)
	}
	if cfg.JWTSecret != "" {
		os.Setenv("JWT_SECRET", cfg.JWTSecret)
	} else {
		os.Setenv("JWT_SECRET", "local-dev-jwt-secret-for-testing-only-2024")
	}

	bridge := security.NewBridge()
	secService := security.NewSecurityService(bridge)

	db, err := database.Open(cfg.DBPath, cfg.DBPassphrase)
	if err != nil {
		log.Fatalf("[RMS] Failed to open database: %v", err)
	}
	defer db.Close()

	if err := db.StartSyncWorker(cfg.SyncURL, cfg.SyncToken); err != nil {
		log.Printf("[RMS] Sync worker warning: %v", err)
	}

	hub := wshub.NewHub()
	go hub.Run()

	// Start Biometrics Engine (reads config from environment, defaults to COM3)
	bioPort := os.Getenv("BIOMETRIC_PORT")
	if bioPort == "" {
		bioPort = "none" // Disabled by default
	}
	bioEngine := biometrics.NewEngine(bioPort, 57600, db, hub)
	go bioEngine.Start()


	pFormatter := printer.NewFormatter()
	pRouter := printer.NewRouter(pFormatter, printer.DefaultConfigs())

	catalog := orders.NewDBCatalog(db)
	if err := catalog.Refresh(); err != nil {
		log.Printf("[RMS] Catalog refresh warning: %v", err)
	}
	orderService := orders.NewOrderService(catalog)
	orderHandler := orders.NewHandler(orderService, secService, hub, pRouter, db)
	inventoryHandler := server.NewInventoryHandler(db, hub)
	txHandler := transactions.NewHandler(db, hub)
	staffHandler := server.NewStaffHandler(db, hub)
	settingsHandler := server.NewSettingsHandler(db, hub)
	wsHandler := wshub.NewHandler(hub, secService)
	authHandler := server.NewAuthHandler(db)
	printerHandler := server.NewPrinterHandler(pRouter)
xprinterHandler := server.NewXprinterHandler(pRouter)

	dashboardHandler := dashboard.NewHandler(db)

	diagnostic.RunSuite(db, hub, cfg.DBPath)

	app := fiber.New(fiber.Config{
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			return c.Status(code).JSON(fiber.Map{"error": err.Error()})
		},
	})

	middleware.Register(app)
	server.RegisterRoutes(app, secService, orderHandler, wsHandler, authHandler, inventoryHandler, staffHandler, settingsHandler, txHandler, printerHandler, xprinterHandler, dashboardHandler)

	serverErrors := make(chan error, 1)
	go func() {
		addr := fmt.Sprintf(":%s", cfg.Port)
		log.Printf("[RMS] Starting on %s (env=%s)", addr, cfg.Env)
		if err := app.Listen(addr); err != nil {
			serverErrors <- err
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt, syscall.SIGTERM)

	select {
	case err := <-serverErrors:
		log.Fatalf("[RMS] Fatal: %v", err)

	case sig := <-quit:
		log.Printf("[RMS] Signal %s — shutting down...", sig)

		hub.Stop()
		hub.Wait()

		if err := app.ShutdownWithTimeout(cfg.ShutdownTimeout); err != nil {
			log.Printf("[RMS] Shutdown error: %v", err)
			os.Exit(1)
		}

		log.Println("[RMS] Clean shutdown.")
	}
}
