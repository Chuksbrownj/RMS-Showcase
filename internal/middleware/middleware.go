package middleware

import (
	"io"
	"os"
	"path/filepath"
	"sync"

	"github.com/gofiber/fiber/v2"
	"github.com/gofiber/fiber/v2/middleware/compress"
	"github.com/gofiber/fiber/v2/middleware/cors"
	"github.com/gofiber/fiber/v2/middleware/logger"
	"github.com/gofiber/fiber/v2/middleware/recover"
	"github.com/gofiber/fiber/v2/middleware/requestid"
)

// AccessLogPath is where the request log is mirrored on disk, alongside the
// JSON log.
const AccessLogPath = "access.log"

// accessLogOnce guards opening the file, so a failure to open it cannot take
// the server down — losing the mirror is acceptable, losing the POS is not.
var (
	accessLogOnce sync.Once
	accessLogFile *os.File
)

// accessLogWriter returns a writer that tees every request line into
// <exe dir>/access.log, or nil when the file cannot be opened.
//
// Without this the request log only exists in the console window, which means
// there is no way to answer "did the WhatsApp agent actually call the menu
// endpoint, or did it just say it would?" after the fact — the only proof is
// the screen in front of you at the time. That question comes up every time the
// AI misbehaves, so the answer needs to be greppable.
func accessLogWriter() io.Writer {
	accessLogOnce.Do(func() {
		dir, err := os.Getwd()
		if err != nil {
			return
		}
		f, ferr := os.OpenFile(filepath.Join(dir, AccessLogPath), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if ferr != nil {
			return
		}
		accessLogFile = f
	})
	if accessLogFile == nil {
		return nil
	}
	return accessLogFile
}

func Register(app *fiber.App) {
	app.Use(requestid.New())
	app.Use(compress.New(compress.Config{
		Level: compress.LevelBestSpeed, // Fast compression, dramatically reduces tunnel payload size
	}))

	// The access log goes to the console AND to access.log.
	//
	// Fiber's logger.Output REPLACES stdout rather than adding to it, so
	// pointing it straight at the file silently killed the console window's
	// output — which is the only place the live log was visible from. A tee is
	// what makes both work.
	accessLog := accessLogWriter()
	if accessLog != nil {
		app.Use(logger.New(logger.Config{
			Format: "[${time}] ${locals:requestid} ${method} ${path} → ${status} (${latency})\n",
			Output: io.MultiWriter(os.Stdout, accessLog),
		}))
	} else {
		// No disk mirror available — the console is still the operator's window
		// onto the server, so it must not be lost.
		app.Use(logger.New(logger.Config{
			Format: "[${time}] ${locals:requestid} ${method} ${path} → ${status} (${latency})\n",
		}))
	}

	app.Use(recover.New(recover.Config{
		EnableStackTrace: true,
	}))

	// Android WebView fetches from appassets.androidplatform.net to a private
	// LAN address are subject to Chrome's Private Network Access preflight.
	// Without this header the request never reaches Fiber even though CORS is *.
	app.Use(func(c *fiber.Ctx) error {
		c.Set("Access-Control-Allow-Private-Network", "true")
		return c.Next()
	})

	app.Use(cors.New(cors.Config{
		AllowOrigins: "*",
		AllowMethods: "GET,POST,PUT,PATCH,DELETE,OPTIONS",
		AllowHeaders: "Origin,Content-Type,Authorization,X-Request-ID,X-Workspace-ID,Access-Control-Request-Private-Network",
	}))
}
