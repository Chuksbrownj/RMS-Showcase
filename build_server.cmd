@echo off
cd /d "%~dp0"
go build -o server_fixed.exe ./cmd/server
if %errorlevel% equ 0 (
    echo Build succeeded
) else (
    echo Build failed with error %errorlevel%
)
