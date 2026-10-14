#!/bin/bash

# ==========================================
# RMS Backend Startup Script
# ==========================================

# Load local credentials without putting them in source control.
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

: "${DB_PASSPHRASE?DB_PASSPHRASE must be set (copy .env.example to .env)}"
: "${JWT_SECRET:?JWT_SECRET must be set (copy .env.example to .env)}"
: "${HMAC_SECRET:?HMAC_SECRET must be set (copy .env.example to .env)}"
if [[ -n "${SYNC_URL:-}" && -z "${SYNC_TOKEN:-}" ]] || [[ -z "${SYNC_URL:-}" && -n "${SYNC_TOKEN:-}" ]]; then
  echo "SYNC_URL and SYNC_TOKEN must be set together" >&2
  # exit 1
fi

export DB_PATH="${DB_PATH:-./rms_local.db}"

# Printers are opt-in. Configure RMS_PRINTER_<BAR|GRILL|RESTAURANT>_IP or
# RMS_PRINTER_<BAR|GRILL|RESTAURANT>_USB_PATH when hardware is available.

# Run the server!
echo "Starting RMS Backend (pure-Go SQLite)..."
go run ./cmd/server
