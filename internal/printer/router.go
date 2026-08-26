package printer

import (
	"fmt"
	"log"
	"net"
	"os"
	"time"

	"github.com/officialmsc/rms/internal/models"
)

type Config struct {
	EntityID models.EntityID
	IP       string
	Port     int
	USBPath  string
}

type Router struct {
	printers  map[models.EntityID]*Config
	formatter *Formatter
}

func NewRouter(formatter *Formatter, configs []*Config) *Router {
	r := &Router{
		printers:  make(map[models.EntityID]*Config),
		formatter: formatter,
	}
	for _, c := range configs {
		r.printers[c.EntityID] = c
	}
	return r
}

func DefaultConfigs() []*Config {
	return []*Config{
		{EntityID: models.EntityBar, IP: "192.168.1.101", Port: 9100},
		{EntityID: models.EntityGrill, IP: "192.168.1.102", Port: 9100},
		{EntityID: models.EntityRestaurant, IP: "192.168.1.103", Port: 9100},
	}
}

func (r *Router) PrintSubTicket(ticket models.SubTicket) error {
	cfg, ok := r.printers[ticket.EntityID]
	if !ok {
		return fmt.Errorf("no printer configured for entity %s", ticket.EntityID)
	}

	data := r.formatter.FormatSubTicket(ticket)

	var err error
	if cfg.USBPath != "" {
		err = r.printViaUSB(cfg, data)
	} else {
		err = r.printViaTCP(cfg, data)
	}

	if err != nil {
		log.Printf("[PRINTER] %s print failed: %v", ticket.EntityID, err)
	}
	return err
}

func (r *Router) printViaTCP(cfg *Config, data []byte) error {
	addr := fmt.Sprintf("%s:%d", cfg.IP, cfg.Port)
	conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		return fmt.Errorf("printer unreachable at %s: %w", addr, err)
	}
	defer conn.Close()
	_, err = conn.Write(data)
	return err
}

func (r *Router) printViaUSB(cfg *Config, data []byte) error {
	f, err := os.OpenFile(cfg.USBPath, os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("cannot open USB device %s: %w", cfg.USBPath, err)
	}
	defer f.Close()
	_, err = f.Write(data)
	return err
}
