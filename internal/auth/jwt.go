package auth

import "os"

// GetJWTSecret retrieves secret from env or falls back to static dev key
func GetJWTSecret() []byte {
    secret := os.Getenv("JWT_SECRET")
    if secret == "" {
        // Must match the fallback used in epos_core.dll if env is missing
        secret = "dev-secret-key"
    }
    return []byte(secret)
}
