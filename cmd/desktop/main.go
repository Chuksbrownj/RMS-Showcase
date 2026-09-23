package main

import (
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"
	"embed"

	"github.com/joho/godotenv"
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/attendance"
	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/config"
	"github.com/officialmsc/rms/internal/dashboard"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/diagnostic"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/orders"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/cloudflared"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/server"
	"github.com/officialmsc/rms/internal/transactions"
	"github.com/officialmsc/rms/internal/tunnel"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

//go:embed .env
var embeddedEnv string

//go:embed binaries/*
var bundledBinaries embed.FS

func launchBrowser(url string, quit chan<- os.Signal) {
	switch runtime.GOOS {
	case "windows":
		configDir, _ := os.UserConfigDir()
		profileDir := filepath.Join(configDir, "RMSDesktopProfile")
		
		paths := []string{
			`C:\Program Files\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Google\Chrome\Application\chrome.exe`,
			`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`,
		}
		
		var browserPath string
		for _, p := range paths {
			if _, err := os.Stat(p); err == nil {
				browserPath = p
				break
			}
		}
		
		if browserPath != "" {
			vbsCode := fmt.Sprintf(`
Set objShell = WScript.CreateObject("WScript.Shell")
' 1 = vbNormalFocus (Activates and displays the window)
' True = Wait until the process exits
objShell.Run """%s"" --app=%s --user-data-dir=""%s""", 1, True
`, browserPath, url, profileDir)
			vbsPath := filepath.Join(os.TempDir(), "rms_launcher.vbs")
			os.WriteFile(vbsPath, []byte(vbsCode), 0644)
			
			exec.Command("cscript", "//nologo", vbsPath).Run()
			os.Remove(vbsPath)
		} else {
			// Fallback
			exec.Command("cmd", "/c", "start", "chrome", "--app="+url).Run()
		}
	case "darwin":
		exec.Command("open", url).Run()
	default:
		exec.Command("xdg-open", url).Run()
	}
	// Do not send quit signal here. We leave the server running in the background.
}

func main() {
	if envMap, err := godotenv.Unmarshal(embeddedEnv); err == nil {
		for k, v := range envMap {
			if os.Getenv(k) == "" {
				os.Setenv(k, v)
			}
		}
	}

	tempDir := filepath.Join(os.TempDir(), "rms-binaries")
	os.MkdirAll(tempDir, 0777)

	if data, err := bundledBinaries.ReadFile("binaries/uj-peer-tunneling.exe"); err == nil {
		ujPath := filepath.Join(tempDir, "uj-peer-tunneling.exe")
		os.WriteFile(ujPath, data, 0777)
		os.Setenv("UJ_TUNNEL_EXE", ujPath)
	}

	if data, err := bundledBinaries.ReadFile("binaries/cloudflared.exe"); err == nil {
		cfPath := filepath.Join(tempDir, "cloudflared.exe")
		os.WriteFile(cfPath, data, 0777)
		os.Setenv("CLOUDFLARED_EXE", cfPath)
	}

	// Setup file logger
	logFile, err := os.OpenFile("rms_server.log", os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666)
	if err == nil {
		defer logFile.Close()
		log.SetOutput(io.MultiWriter(os.Stdout, logFile))
	} else {
		log.Printf("[RMS] Warning: could not open log file: %v", err)
	}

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

	if err := db.StartBackupScheduler(6 * time.Hour, "backups"); err != nil {
		log.Printf("[RMS] Backup scheduler warning: %v", err)
	}

	hub := wshub.NewHub()
	go hub.Run()

	pFormatter := printer.NewFormatter()
	pRouter := printer.NewRouter(pFormatter, db, hub)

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
	
	// New Biometrics and Attendance
	cwd, _ := os.Getwd() // Assuming we run from project root
	biometricSvc := biometrics.NewService(db, cwd)
	biometricHandler := biometrics.NewHandler(biometricSvc, db)
	attendanceSvc := attendance.NewService(db)
	attendanceHandler := attendance.NewHandler(attendanceSvc, biometricSvc)

	authHandler := server.NewAuthHandler(db, biometricSvc, hub)
	printerHandler := server.NewPrinterHandler(pRouter, db)
	xprinterHandler := server.NewXprinterHandler(pRouter)

	dashboardHandler := dashboard.NewHandler(db)
	// Peer tunnel supervisor: keeps uj-peer-tunneling.exe alive for the whole
	// server lifecycle, restarting it whenever it drops.
	backendPort, _ := strconv.Atoi(cfg.Port)
	if backendPort <= 0 {
		backendPort = 8080
	}
	tunnelSup := tunnel.New(tunnel.ConfigFromEnv(backendPort))
	tunnelSup.Start(log.Default())
	defer tunnelSup.Stop()
	tunnelHandler := server.NewTunnelHandler(tunnelSup)
	notificationHandler := server.NewNotificationHandler(db)
	tableHandler := server.NewTableHandler(db)

	// Cloudflared Quick Tunnel supervisor
	cfSup := cloudflared.NewSupervisor(backendPort)
	cfSup.Start()
	defer cfSup.Stop()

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

	diagnosticHandler := server.NewDiagnosticHandler(db)

	middleware.Register(app)
	server.RegisterRoutes(app, secService, orderHandler, wsHandler, authHandler, inventoryHandler, staffHandler, settingsHandler, txHandler, printerHandler, xprinterHandler, dashboardHandler, biometricHandler, attendanceHandler, tunnelHandler, notificationHandler, tableHandler, cfSup, diagnosticHandler)

	if ts := tunnelSup.Status(); ts.AccessURL != "" {
		log.Printf("[TUNNEL] access link: %s", ts.AccessURL)
		log.Printf("[TUNNEL] private tunnel: %s", ts.PrivateTunnel)
	}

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

	// Launch browser after a short delay to let server bind
	go func() {
		// Just wait a tiny bit for Listen to fail if port is taken
		time.Sleep(1 * time.Second)
		launchBrowser(fmt.Sprintf("http://localhost:%s", cfg.Port), quit)
	}()

	select {
	case err := <-serverErrors:
		log.Printf("[RMS] Server startup failed (duplicate instance or port in use): %v", err)
		log.Printf("[RMS] An instance may already be running. A browser was opened.")
		// Wait 2 seconds before exiting to ensure browser launch command had time
		time.Sleep(2 * time.Second)
		os.Exit(1)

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
