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

# Ensure .env is copied to bin so binaries in bin/ always find the configuration and secrets
if (Test-Path ".env") {
    Copy-Item ".env" "bin\.env" -Force
}

Write-Host "[1/3] Compiling RMS-NATIVE.exe (server console visible on screen)..." -ForegroundColor Yellow
go build -ldflags="-s -w" -o "bin\RMS-NATIVE.exe" ./cmd/native

if ($LASTEXITCODE -ne 0) {
    Write-Error "RMS-NATIVE build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[2/3] Compiling rms-native-standalone.exe (server runs hidden, no console window)..." -ForegroundColor Yellow
go build -ldflags="-H windowsgui -s -w" -o "bin\rms-native-standalone.exe" ./cmd/native

if ($LASTEXITCODE -ne 0) {
    Write-Error "rms-native-standalone build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[3/5] Compiling client.exe (subsystem: windowsgui, no server/console window showing)..." -ForegroundColor Yellow
go build -ldflags="-H windowsgui -s -w" -o "bin\client.exe" ./cmd/client

if ($LASTEXITCODE -ne 0) {
    Write-Error "client.exe build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}
Copy-Item "bin\client.exe" "bin\RMS-Client.exe" -Force

Write-Host "[4/5] Compiling rms-server.exe (headless dedicated server)..." -ForegroundColor Yellow
go build -ldflags="-s -w" -o "bin\rms-server.exe" ./cmd/server

if ($LASTEXITCODE -ne 0) {
    Write-Error "rms-server build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[5/5] Compiling Android APK for low-end tablets and EPOS handhelds..." -ForegroundColor Yellow
dotnet build RMSWrapper\RMSWrapper.csproj -c Release | Out-Null

$apkCandidates = @(
    "RMSWrapper\bin\Release\net10.0-android\publish\com.companyname.RMSWrapper-Signed.apk",
    "RMSWrapper\bin\Release\net10.0-android\com.companyname.RMSWrapper-Signed.apk",
    "RMSWrapper\bin\Release\net10.0-android\android-arm64\publish\com.companyname.RMSWrapper-Signed.apk"
)

$apkFound = $false
foreach ($apk in $apkCandidates) {
    if (Test-Path $apk) {
        Copy-Item $apk "bin\RMS-POS-Android.apk" -Force
        Copy-Item $apk "bin\com.companyname.RMSWrapper-Signed.apk" -Force
        Copy-Item $apk "bin\RMSWrapper.apk" -Force
        $apkSizeMB = [math]::Round(((Get-Item "bin\RMS-POS-Android.apk").Length / 1MB), 2)
        Write-Host "      Bundled Android APK to bin\RMS-POS-Android.apk ($apkSizeMB MB)" -ForegroundColor Green
        $apkFound = $true
        break
    }
}

if (-not $apkFound) {
    Write-Warning "Android APK file not found to copy to bin\"
}

Write-Host "[6/6] Compiling Inno Setup Windows Installer..." -ForegroundColor Yellow
$isccPaths = @(
    "iscc.exe",
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
    (Join-Path ${env:ProgramFiles} "Inno Setup 6\ISCC.exe")
)
$foundIscc = $null
foreach ($p in $isccPaths) {
    if (Get-Command $p -ErrorAction SilentlyContinue) { $foundIscc = $p; break }
    elseif (Test-Path $p) { $foundIscc = $p; break }
}
if ($foundIscc) {
    & $foundIscc (Join-Path $rootDir "packaging\RMS-Setup.iss") | Out-Null
    if (Test-Path "release\RMS-POS-Setup-v1.0.exe") {
        Copy-Item "release\RMS-POS-Setup-v1.0.exe" "bin\RMS-POS-Setup-v1.0.exe" -Force
        $setupSizeMB = [math]::Round(((Get-Item "bin\RMS-POS-Setup-v1.0.exe").Length / 1MB), 2)
        Write-Host "      Windows Installer created at bin\RMS-POS-Setup-v1.0.exe ($setupSizeMB MB)" -ForegroundColor Green
    }
} else {
    Write-Warning "Inno Setup (ISCC.exe) not found; installer skipped."
}

Write-Host "Done! Applications created in bin\:" -ForegroundColor Green
Write-Host "  * bin\RMS-NATIVE.exe             -> Server terminal window shows on screen" -ForegroundColor White
Write-Host "  * bin\rms-native-standalone.exe  -> Server runs hidden, only RMS window shows" -ForegroundColor White
Write-Host "  * bin\RMS-Client.exe             -> Smart Thin Client with embedded offline UI" -ForegroundColor White
Write-Host "  * bin\rms-server.exe             -> Headless backend server" -ForegroundColor White
Write-Host "  * bin\RMS-POS-Android.apk        -> Low-end Android APK with hardware acceleration" -ForegroundColor White
Write-Host "  * bin\RMS-POS-Setup-v1.0.exe     -> Complete Windows Inno Setup Suite Installer" -ForegroundColor White
Write-Host "=========================================" -ForegroundColor Cyan

