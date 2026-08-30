package printer

import (
	"fmt"
	"log"
	"net"
	"os"
	"strconv"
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
	configs := make([]*Config, 0, 3)
	for _, entity := range []models.EntityID{models.EntityBar, models.EntityGrill, models.EntityRestaurant} {
		key := "RMS_PRINTER_" + string(entity)
		ip := os.Getenv(key + "_IP")
		usbPath := os.Getenv(key + "_USB_PATH")
		if ip == "" && usbPath == "" {
			continue
		}

		port := 9100
		if rawPort := os.Getenv(key + "_PORT"); rawPort != "" {
			if parsed, err := strconv.Atoi(rawPort); err == nil && parsed > 0 && parsed <= 65535 {
				port = parsed
			}
		}
		configs = append(configs, &Config{EntityID: entity, IP: ip, Port: port, USBPath: usbPath})
	}
	return configs
}

func (r *Router) PrintSubTicket(ticket models.SubTicket) error {
	cfg, ok := r.printers[ticket.EntityID]
	if !ok {
		return nil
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
	addr := net.JoinHostPort(cfg.IP, strconv.Itoa(cfg.Port))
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
