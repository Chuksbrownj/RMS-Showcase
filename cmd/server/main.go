package main

import (
	"embed"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"time"

	"github.com/gofiber/fiber/v2"
	"github.com/joho/godotenv"

	"github.com/officialmsc/rms/internal/ai"
	"github.com/officialmsc/rms/internal/attendance"
	"github.com/officialmsc/rms/internal/biometrics"
	"github.com/officialmsc/rms/internal/cloudflared"
	"github.com/officialmsc/rms/internal/config"
	"github.com/officialmsc/rms/internal/cravey"
	"github.com/officialmsc/rms/internal/dashboard"
	"github.com/officialmsc/rms/internal/database"
	"github.com/officialmsc/rms/internal/diagnostic"
	"github.com/officialmsc/rms/internal/discovery"
	"github.com/officialmsc/rms/internal/license"
	"github.com/officialmsc/rms/internal/logger"
	"github.com/officialmsc/rms/internal/middleware"
	"github.com/officialmsc/rms/internal/orders"
	"github.com/officialmsc/rms/internal/printer"
	"github.com/officialmsc/rms/internal/security"
	"github.com/officialmsc/rms/internal/server"
	"github.com/officialmsc/rms/internal/transactions"
	"github.com/officialmsc/rms/internal/tunnel"
	wshub "github.com/officialmsc/rms/internal/websocket"
)

//go:embed .env
var embeddedEnv string

// hideWindowAttr detaches a spawned helper from any console so background
// services (whatsapp-agent-desktop.exe) never pop a window over the POS UI.
// CREATE_NO_WINDOW is required as well as HideWindow: a console-subsystem child
// of a GUI process otherwise gets a fresh console allocated on screen.
func hideWindowAttr() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: 0x08000000, // CREATE_NO_WINDOW
	}
}

//go:embed binaries/*
var bundledBinaries embed.FS

func launchBrowser(url string) {
	var cmd *exec.Cmd
	// Chromium keeps Web Audio muted until the first click; without this switch
	// the frontend's launch chime and ready beep never sound on a fresh window.
	const autoplay = "--autoplay-policy=no-user-gesture-required"
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("cmd", "/c", "start", "chrome", autoplay, "--app="+url)
		if err := cmd.Run(); err != nil {
			// Fallback if Chrome is not in PATH or not installed
			exec.Command("cmd", "/c", "start", "msedge", autoplay, "--app="+url).Run()
		}
	case "darwin":
		exec.Command("open", url).Start()
	default:
		exec.Command("xdg-open", url).Start()
	}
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

	// Setup file logger with automatic log rotation (10MB max, retain 3 historical archives).
	logWriter, err := logger.NewRotatingLogWriter("rms_server.log", 10*1024*1024, 3)
	if err == nil {
		defer logWriter.Close()
		log.SetOutput(io.MultiWriter(os.Stdout, logWriter))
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

	if err := db.StartBackupScheduler(6*time.Hour, "backups"); err != nil {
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
	attendanceHandler := attendance.NewHandler(attendanceSvc, biometricSvc, hub)

	authHandler := server.NewAuthHandler(db, biometricSvc, hub)
	printerHandler := server.NewPrinterHandler(pRouter, db)
	go printerHandler.StartPrintRetryWorker()
	xprinterHandler := server.NewXprinterHandler(pRouter)

	dashboardHandler := dashboard.NewHandler(db)
	dashboardHandler.SetHub(hub)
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

	// Launch Rust AI
	var aiCmd *exec.Cmd
	exePath, _ := os.Executable()
	exeDir := filepath.Dir(exePath)

	aiBaseDir := cwd
	if _, err := os.Stat(filepath.Join(aiBaseDir, "whatsapp_agent")); os.IsNotExist(err) {
		aiBaseDir = filepath.Join(cwd, "..")
	}

	aiPath := ""
	for _, cand := range []string{
		filepath.Join(exeDir, "whatsapp-agent-desktop.exe"),
		filepath.Join(aiBaseDir, "whatsapp_agent", "whatsapp-agent-desktop.exe"),
	} {
		if _, err := os.Stat(cand); err == nil {
			aiPath = cand
			break
		}
	}

	if aiPath != "" {
		log.Printf("[RMS] Starting Rust AI (%s)", aiPath)
		aiCmd = exec.Command(aiPath)
		aiCmd.SysProcAttr = hideWindowAttr()
		aiCmd.Dir = filepath.Join(aiBaseDir, "whatsapp_agent")
		aiCmd.Env = append(os.Environ(), fmt.Sprintf("RESTAURANT_API_URL=http://127.0.0.1:%d", backendPort))
		// Log AI output into the server log
		if aiLogFile, err := os.OpenFile("rms_server.log", os.O_RDWR|os.O_CREATE|os.O_APPEND, 0666); err == nil {
			aiCmd.Stdout = aiLogFile
			aiCmd.Stderr = aiLogFile
		} else {
			aiCmd.Stdout = os.Stdout
			aiCmd.Stderr = os.Stderr
		}
		if err := aiCmd.Start(); err != nil {
			log.Printf("[RMS] Failed to start Rust AI: %v", err)
			aiCmd = nil
		}
	} else {
		log.Printf("[RMS] Rust AI not found at %s: %v", aiPath, err)
	}

	diagnostic.RunSuite(db, hub, cfg.DBPath)

	app := fiber.New(fiber.Config{
		// Raised from Fiber's 4 MB default so the CFD media manager can upload
		// promo pictures and clips from the operator's machine (see
		// internal/cfdmedia for the per-type ceilings, which are the real
		// limit).
		BodyLimit: 64 << 20,
		ErrorHandler: func(c *fiber.Ctx, err error) error {
			code := fiber.StatusInternalServerError
			if e, ok := err.(*fiber.Error); ok {
				code = e.Code
			}
			return c.Status(code).JSON(fiber.Map{"error": err.Error()})
		},
	})

	diagnosticHandler := server.NewDiagnosticHandler(db)
	diagnosticHandler.SetHub(hub)
	aiHandler := ai.NewAIHandler(db)

	licenseSvc, err := license.NewService(db.RawDB())
	if err != nil {
		log.Fatalf("[RMS] Failed to initialize license service: %v", err)
	}
	licenseHandler := license.NewHandler(licenseSvc)
	craveySvc := cravey.NewService(db, hub, orderHandler)
	orderHandler.SetExternalOrderHook(craveySvc)
	inventoryHandler.SetMenuSyncHook(craveySvc)
	settingsHandler.SetMenuSyncHook(craveySvc)
	craveySvc.Start()
	craveyHandler := cravey.NewHandler(craveySvc)

	middleware.Register(app)
	server.RegisterRoutes(app, secService, orderHandler, wsHandler, authHandler, inventoryHandler, staffHandler, settingsHandler, txHandler, printerHandler, xprinterHandler, dashboardHandler, biometricHandler, attendanceHandler, tunnelHandler, notificationHandler, tableHandler, cfSup, diagnosticHandler, aiHandler, licenseHandler, licenseSvc, craveyHandler)

	portInt, _ := strconv.Atoi(cfg.Port)
	if portInt == 0 {
		portInt = 8080
	}
	discServer := discovery.NewServer(portInt, "RMS Main Station", "")
	if ts := tunnelSup.Status(); ts.AccessURL != "" {
		log.Printf("[TUNNEL] access link: %s", ts.AccessURL)
		log.Printf("[TUNNEL] private tunnel: %s", ts.PrivateTunnel)
	}
	// Advertise every usable route so clients can pick LAN first, then the
	// token-gated LAN-only uj-peer proxy, then the public Cloudflare Quick
	// Tunnel. The peer host is rewritten per request to the interface facing
	// the caller, and its token is preserved.
	updateDiscoveryURLs := func() {
		if ts := tunnelSup.Status(); ts.Enabled && ts.AccessURL != "" {
			discServer.SetPeerURL(ts.AccessURL)
		} else {
			discServer.SetPeerURL("")
		}
		discServer.SetCloudflareURL(cfSup.GetURL())
	}
	updateDiscoveryURLs()
	if err := discServer.Start(); err != nil {
		log.Printf("[DISCOVERY] Warning: %v", err)
	}
	// Keep the beacon current, especially for ephemeral quick tunnels that
	// receive a new hostname after every restart. Clear dead URLs so clients
	// do not keep retrying stale links.
	go func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for range ticker.C {
			updateDiscoveryURLs()
		}
	}()

	serverErrors := make(chan error, 1)
	go func() {
		addr := fmt.Sprintf(":%s", cfg.Port)
		log.Printf("[RMS] Starting on %s (env=%s)", addr, cfg.Env)
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			serverErrors <- err
			return
		}
		if err := app.Listener(ln); err != nil {
			serverErrors <- err
		}
	}()

	// Launch browser after a short delay to let server bind
	go func() {
		// Just wait a tiny bit for Listen to fail if port is taken
		time.Sleep(1 * time.Second)
		launchBrowser(fmt.Sprintf("http://localhost:%s", cfg.Port))
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, os.Interrupt, syscall.SIGTERM)

	select {
	case err := <-serverErrors:
		log.Printf("[RMS] Server startup failed (duplicate instance or port in use): %v", err)
		log.Printf("[RMS] An instance may already be running. A browser was opened.")
		// Wait 2 seconds before exiting to ensure browser launch command had time
		time.Sleep(2 * time.Second)
		os.Exit(1)

	case sig := <-quit:
		log.Printf("[RMS] Signal %s — shutting down...", sig)

		if aiCmd != nil && aiCmd.Process != nil {
			aiCmd.Process.Kill()
		}

		discServer.Stop()
		craveySvc.Stop()
		hub.Stop()
		hub.Wait()

		if err := app.ShutdownWithTimeout(cfg.ShutdownTimeout); err != nil {
			log.Printf("[RMS] Shutdown error: %v", err)
			os.Exit(1)
		}

		log.Println("[RMS] Clean shutdown.")
	}
}
