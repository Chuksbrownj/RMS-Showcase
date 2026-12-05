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
const AccessLogPath = "access.log"

// accessLogOnce guards opening the file, so a failure to open it cannot take
var (
	accessLogOnce sync.Once
	accessLogFile *os.File
)

// accessLogWriter returns a writer that tees every request line into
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
		Level: compress.LevelBestSpeed,
	}))

	accessLog := accessLogWriter()
	if accessLog != nil {
		app.Use(logger.New(logger.Config{
			Format: "[${time}] ${locals:requestid} ${method} ${path} → ${status} (${latency})\n",
			Output: io.MultiWriter(accessLog, os.Stdout),
		}))
	} else {
		app.Use(logger.New(logger.Config{
			Format: "[${time}] ${locals:requestid} ${method} ${path} → ${status} (${latency})\n",
		}))
	}

	app.Use(recover.New(recover.Config{
		EnableStackTrace: true,
	}))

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
