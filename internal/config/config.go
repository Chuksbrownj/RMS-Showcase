package config

import (
	"os"
	"strconv"
	"time"
)

type Config struct {
	Port              string
	ShutdownTimeout   time.Duration
	Env               string
	RustBridgeEnabled bool
	DBPath            string
	DBPassphrase      string
	SupabaseURL       string
	SupabaseKey       string
}

func Load() *Config {
	return &Config{
		Port:              getEnv("PORT", "8080"),
		ShutdownTimeout:   getDurationEnv("SHUTDOWN_TIMEOUT_SECONDS", 10) * time.Second,
		Env:               getEnv("APP_ENV", "development"),
		RustBridgeEnabled: getBoolEnv("RUST_BRIDGE_ENABLED", false),
		DBPath:            getEnv("DB_PATH", "./rms_local.db"),
		DBPassphrase:      getEnv("DB_PASSPHRASE", ""),
		SupabaseURL:       getEnv("SUPABASE_URL", ""),
		SupabaseKey:       getEnv("SUPABASE_API_KEY", ""),
	}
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
