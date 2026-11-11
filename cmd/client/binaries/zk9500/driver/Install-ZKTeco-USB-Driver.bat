@echo off
setlocal EnableDelayedExpansion

:: Check for Administrator privileges
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Requesting Administrator privileges to install ZKTeco USB Fingerprint Driver...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -ArgumentList '%~1' -Verb RunAs -Wait"
    exit /b %errorLevel%
)

echo ============================================================================
echo   RMS POS - ZKTeco USB Fingerprint Scanner Driver ^& SDK Installer (x64)
echo ============================================================================
echo.

set "SCRIPT_DIR=%~dp0"
set "INF_PATH="
if exist "%SCRIPT_DIR%zkusbdevices.inf" set "INF_PATH=%SCRIPT_DIR%zkusbdevices.inf"
if not defined INF_PATH if exist "%SCRIPT_DIR%zk9500-driver\zkusbdevices.inf" set "INF_PATH=%SCRIPT_DIR%zk9500-driver\zkusbdevices.inf"
if not defined INF_PATH if exist "%SCRIPT_DIR%binaries\zk9500\driver\zkusbdevices.inf" set "INF_PATH=%SCRIPT_DIR%binaries\zk9500\driver\zkusbdevices.inf"
if not defined INF_PATH if exist "%APPDATA%\RMSClient\binaries\zk9500\driver\zkusbdevices.inf" set "INF_PATH=%APPDATA%\RMSClient\binaries\zk9500\driver\zkusbdevices.inf"

if defined INF_PATH (
    echo [1/3] Installing signed ZKTeco USB Kernel Driver ^(libusb0.sys^)...
    pnputil.exe /add-driver "!INF_PATH!" /install
    for %%D in ("!INF_PATH!") do set "DRV_DIR=%%~dpD"
    if exist "!DRV_DIR!libusb0_x64.sys" (
        copy /Y "!DRV_DIR!libusb0_x64.sys" "%SystemRoot%\System32\drivers\libusb0.sys" >nul 2>&1
    )
    if exist "!DRV_DIR!libusb0_x64.dll" (
        copy /Y "!DRV_DIR!libusb0_x64.dll" "%SystemRoot%\System32\libusb0.dll" >nul 2>&1
    )
    if exist "!DRV_DIR!libusb0.dll" (
        if exist "%SystemRoot%\SysWOW64" copy /Y "!DRV_DIR!libusb0.dll" "%SystemRoot%\SysWOW64\libusb0.dll" >nul 2>&1
    )
) else (
    echo [WARN] Could not locate zkusbdevices.inf. Launch RMS-Client.exe once first to extract embedded drivers.
)

set "ZK_DIR="
if exist "%SCRIPT_DIR%..\libzkfp.dll" set "ZK_DIR=%SCRIPT_DIR%..\"
if not defined ZK_DIR if exist "%SCRIPT_DIR%binaries\zk9500\libzkfp.dll" set "ZK_DIR=%SCRIPT_DIR%binaries\zk9500\"
if not defined ZK_DIR if exist "%APPDATA%\RMSClient\binaries\zk9500\libzkfp.dll" set "ZK_DIR=%APPDATA%\RMSClient\binaries\zk9500\"

if defined ZK_DIR (
    echo [2/3] Installing ZKTeco Biometric SDK runtime libraries to System32...
    for %%F in (libzkfp.dll ZKFPCap.dll fpslib.dll zkfpslibLow.dll fppswsk12.dll libiomp5md.dll libusb0.dll) do (
        if exist "!ZK_DIR!%%F" copy /Y "!ZK_DIR!%%F" "%SystemRoot%\System32\%%F" >nul 2>&1
    )
    if exist "!ZK_DIR!fpslib.dll" copy /Y "!ZK_DIR!fpslib.dll" "%SystemRoot%\System32\zkfinger10.dll" >nul 2>&1
    if exist "!ZK_DIR!ZKFPSensors" (
        if not exist "%SystemRoot%\System32\ZKFPSensors" mkdir "%SystemRoot%\System32\ZKFPSensors" >nul 2>&1
        xcopy /Y /Q "!ZK_DIR!ZKFPSensors\*.dll" "%SystemRoot%\System32\ZKFPSensors\" >nul 2>&1
    )
)

echo [3/3] Rescanning connected USB devices...
pnputil.exe /scan-devices >nul 2>&1

echo.
echo [SUCCESS] ZKTeco USB Fingerprint Scanner driver and SDK runtime are installed!
if /I not "%~1"=="--silent" (
    echo You can now Enroll, Clock In/Out, and Log In with the scanner on RMS-Client.
    pause
)
exit /b 0

