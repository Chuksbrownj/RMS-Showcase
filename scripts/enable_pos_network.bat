@echo off
:: Enable administrator privileges
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Requesting Administrator privileges to configure Windows Firewall...
    powershell -Command "Start-Process cmd -ArgumentList '/c \"%~fnx0\"' -Verb RunAs"
    exit /b
)

echo =======================================================
echo   RMS POS Local Network & Firewall Setup
echo =======================================================
echo.

echo 1. Allowing Port 8080 through Windows Firewall...
netsh advfirewall firewall delete rule name="RMS POS Server Port 8080" >nul 2>&1
netsh advfirewall firewall add rule name="RMS POS Server Port 8080" dir=in action=allow protocol=TCP localport=8080 profile=any >nul
if %errorLevel% equ 0 (
    echo    [OK] Port 8080 is now ALLOWED in Windows Firewall for all profiles!
) else (
    echo    [WARN] Could not set firewall rule directly.
)

echo.
echo 2. Setting Wi-Fi network profile to 'Private'...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$wifi = Get-NetConnectionProfile -InterfaceAlias 'Wi-Fi' -ErrorAction SilentlyContinue; if ($wifi) { Set-NetConnectionProfile -InterfaceIndex $wifi.InterfaceIndex -NetworkCategory Private; Write-Host '   [OK] Network is now set to PRIVATE (Local sharing enabled).' } else { Write-Host '   [WARN] Wi-Fi adapter not found.' }"

echo.
echo =======================================================
echo   SUCCESS! Your POS Server is now reachable on Local Wi-Fi.
echo =======================================================
echo.
echo Use the following IP address on your Handheld APK / Client:
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ips = Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -like '*Wi-Fi*' -or $_.InterfaceAlias -like '*Ethernet*' -and $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }; foreach ($ip in $ips) { Write-Host ('   >>> http://' + $ip.IPAddress + ':8080') -ForegroundColor Green }"
echo.
echo =======================================================
pause
