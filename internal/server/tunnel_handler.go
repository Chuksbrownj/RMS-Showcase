package server

import (
	"github.com/gofiber/fiber/v2"

	"github.com/officialmsc/rms/internal/tunnel"
)

type TunnelHandler struct {
	sup *tunnel.Supervisor
}

func NewTunnelHandler(sup *tunnel.Supervisor) *TunnelHandler {
	return &TunnelHandler{sup: sup}
}

// Status reports the live tunnel supervisor state, including the access URL
// staff can use to reach the app from any LAN device.
func (h *TunnelHandler) Status(c *fiber.Ctx) error {
	return c.JSON(h.sup.Status())
}

// Restart force-kills the tunnel process so the watch-dog relaunches it.
func (h *TunnelHandler) Restart(c *fiber.Ctx) error {
	h.sup.Restart()
	return c.JSON(fiber.Map{"status": "restarting"})
}