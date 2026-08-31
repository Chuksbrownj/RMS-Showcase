package config

import (
	"fmt"
	"os"
	"strconv"
	"time"
)

type Config struct {
	Env             string
	Port            string
	ShutdownTimeout time.Duration
	DBPath          string
	DBPassphrase    string
	SyncURL         string
	SyncToken       string
	JWTSecret       string
	HMACSecret      string
}

func Load() *Config {
	return &Config{
		Env:             getEnv("APP_ENV", "development"),
		Port:            getEnv("PORT", "8080"),
		ShutdownTimeout: getDurationEnv("SHUTDOWN_TIMEOUT_SECONDS", 10) * time.Second,
		DBPath:          getEnv("DB_PATH", "./rms_local.db"),
		DBPassphrase:    getEnv("DB_PASSPHRASE", ""),
		SyncURL:         getEnv("SYNC_URL", ""),
		SyncToken:       getEnv("SYNC_TOKEN", ""),
		JWTSecret:       getEnv("JWT_SECRET", "dev-secret-key"),
		HMACSecret:      getEnv("HMAC_SECRET", ""),
	}
}

// Validate rejects unsafe production configuration without exposing secret values.
func (c *Config) Validate() error {
	if (c.SyncURL == "") != (c.SyncToken == "") {
		return fmt.Errorf("SYNC_URL and SYNC_TOKEN must be configured together")
	}
	if c.Env != "production" {
		return nil
	}
	for name, value := range map[string]string{
		"DB_PASSPHRASE": c.DBPassphrase,
		"JWT_SECRET":    c.JWTSecret,
		"HMAC_SECRET":   c.HMACSecret,
	} {
		if value == "" {
			return fmt.Errorf("%s must be set in production", name)
		}
	}
	return nil
}

func getEnv(key, fallback string) string {
	if val, ok := os.LookupEnv(key); ok && val != "" {
		return val
	}
	return fallback
}

func getDurationEnv(key string, fallback time.Duration) time.Duration {
	val, ok := os.LookupEnv(key)
	if !ok || val == "" {
		return fallback
	}
	n, err := strconv.Atoi(val)
	if err != nil {
		return fallback
	}
	return time.Duration(n)
}

func getBoolEnv(key string, fallback bool) bool {
	val, ok := os.LookupEnv(key)
	if !ok || val == "" {
		return fallback
	}
	b, err := strconv.ParseBool(val)
	if err != nil {
		return fallback
	}
	return b
}
