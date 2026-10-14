$ErrorActionPreference = "Stop"

Write-Host "=========================================" -ForegroundColor Cyan
Write-Host "       Building RMS Native for Windows   " -ForegroundColor Cyan
Write-Host "=========================================" -ForegroundColor Cyan

$rootDir = Split-Path -Parent $PSScriptRoot
Set-Location $rootDir

# Ensure bin directory exists
if (-not (Test-Path "bin")) {
    New-Item -ItemType Directory -Force -Path "bin" | Out-Null
}

Write-Host "[1/2] Compiling standalone Windows Desktop application (cmd/native)..." -ForegroundColor Yellow
# Flags:
# -H windowsgui: Suppresses command prompt / console window (no server terminal appears)
# -s -w: Strips debug symbols to reduce binary size and optimize performance
go build -ldflags="-H windowsgui -s -w" -o "bin\RMS-NATIVE.exe" ./cmd/native

if ($LASTEXITCODE -ne 0) {
    Write-Error "Build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[2/2] Done! Native Desktop application 'bin\RMS-NATIVE.exe' created." -ForegroundColor Green
Write-Host ""
Write-Host "Application Features:" -ForegroundColor White
Write-Host "  * No command prompt / server terminal pops up (-H windowsgui)" -ForegroundColor Gray
Write-Host "  * Native Windows Desktop window (Microsoft Edge WebView2)" -ForegroundColor Gray
Write-Host "  * Embedded frontend UI and SQLite engine" -ForegroundColor Gray
Write-Host "  * Embedded application icon" -ForegroundColor Gray
Write-Host ""
Write-Host "Double click 'bin\RMS-NATIVE.exe' to launch the application." -ForegroundColor Cyan
Write-Host "=========================================" -ForegroundColor Cyan
