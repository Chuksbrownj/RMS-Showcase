$ErrorActionPreference = "Stop"

Write-Host "========================================="
Write-Host "       Building RMS for Windows          "
Write-Host "========================================="

Write-Host "[1/2] Compiling Go backend..."
# Compiling without -H windowsgui so we can see any panic/logs in terminal during early rollout
go build -o .\bin\rms-server.exe ./cmd/server

Write-Host "[2/2] Done! Executable 'rms-server.exe' created in the bin folder."
Write-Host "Double click 'bin\rms-server.exe' to launch the server and open Chrome."
Write-Host "========================================="
