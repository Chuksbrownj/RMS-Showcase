$ErrorActionPreference = "Stop"

Write-Host "=========================================================" -ForegroundColor Cyan
Write-Host "       RMS Suite -- Full Windows & Android Packaging     " -ForegroundColor Cyan
Write-Host "=========================================================" -ForegroundColor Cyan

$rootDir = Split-Path -Parent $PSScriptRoot
Set-Location $rootDir

$releaseDir = Join-Path $rootDir "release\RMS-POS-v1.0"
$binDir = Join-Path $rootDir "bin"
$serverExePath = Join-Path $binDir "RMS-NATIVE.exe"
$clientExePath = Join-Path $binDir "RMS-Client.exe"

# 1. Clean and prepare release directory
Write-Host "[1/6] Preparing output directory: release\RMS-POS-v1.0..." -ForegroundColor Yellow
if (Test-Path $releaseDir) {
    Remove-Item -Recurse -Force $releaseDir -ErrorAction SilentlyContinue
}
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null
New-Item -ItemType Directory -Force -Path $binDir | Out-Null

# 2. Build Native Main App (Server + POS GUI)
Write-Host "[2/6] Compiling Main Station (cmd/native -> RMS-NATIVE.exe)..." -ForegroundColor Yellow
Write-Host "      - Subsystem: console (server window opens alongside the POS - live logs)" -ForegroundColor Gray
Write-Host "      - Stripping debug symbols: -s -w" -ForegroundColor Gray

go build -ldflags="-s -w" -o $serverExePath ./cmd/native
if ($LASTEXITCODE -ne 0) {
    Write-Error "Main Station compilation failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}
$sSizeMB = [math]::Round(((Get-Item $serverExePath).Length / 1MB), 2)
Write-Host "      RMS-NATIVE.exe built: $sSizeMB MB" -ForegroundColor Green
Copy-Item $serverExePath -Destination (Join-Path $releaseDir "RMS-NATIVE.exe") -Force

# 3. Build Native Remote Register Client (cmd/client -> RMS-Client.exe)
Write-Host "[3/6] Compiling Remote Register Client (cmd/client -> RMS-Client.exe)..." -ForegroundColor Yellow
Write-Host "      - Connects to Main Station via Cloudflare / Peer Tunnel link" -ForegroundColor Gray
Write-Host "      - Native WebView2 desktop window (NO browser chrome)" -ForegroundColor Gray
Write-Host "      - Proxies hardware receipts, ESC/POS, and pole displays" -ForegroundColor Gray

go build -ldflags="-H windowsgui -s -w" -o $clientExePath ./cmd/client
if ($LASTEXITCODE -ne 0) {
    Write-Error "Client compilation failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}
$cSizeMB = [math]::Round(((Get-Item $clientExePath).Length / 1MB), 2)
Write-Host "      RMS-Client.exe built: $cSizeMB MB (with embedded display drivers)" -ForegroundColor Green
Copy-Item $clientExePath -Destination (Join-Path $releaseDir "RMS-Client.exe") -Force

# 4. Bundle Android Tablet / Handheld APK
Write-Host "[4/6] Bundling Android APK (RMSWrapper)..." -ForegroundColor Yellow
$apkCandidates = @(
    "bin\RMS-SmartPOS-Latest.apk",
    "bin\RMS-POS-Android.apk",
    "RMSWrapper\bin\Release\net10.0-android\com.companyname.RMSWrapper-Signed.apk",
    "RMSWrapper\bin\Release\net10.0-android\publish\com.companyname.RMSWrapper-Signed.apk",
    "bin\net10.0-android\publish\com.companyname.RMSWrapper-Signed.apk",
    "bin\net10.0-android\com.companyname.RMSWrapper-Signed.apk",
    "bin\net10.0-android\com.companyname.RMSWrapper.apk"
)

$foundApk = $null
foreach ($apk in $apkCandidates) {
    if (Test-Path $apk) {
        $foundApk = $apk
        break
    }
}

if ($foundApk) {
    $destApk = Join-Path $releaseDir "RMS-POS-Android.apk"
    Copy-Item $foundApk -Destination $destApk -Force
    $apkSizeMB = [math]::Round(((Get-Item $destApk).Length / 1MB), 2)
    Write-Host "      RMS-POS-Android.apk bundled: $apkSizeMB MB" -ForegroundColor Green
} else {
    Write-Host "      (Warning) Android APK not found in bin/net10.0-android" -ForegroundColor DarkYellow
}

# 5. Bundle Configuration & WhatsApp AI Agent Sidecar
Write-Host "[5/6] Bundling configuration and sidecars..." -ForegroundColor Yellow
if (Test-Path ".env") {
    $destEnv = Join-Path $releaseDir ".env"
    Copy-Item ".env" -Destination $destEnv -Force
    (Get-Item $destEnv).Attributes = 'Hidden'
    Write-Host "      Bundled current .env configuration (marked as Hidden)" -ForegroundColor Green
} elseif (Test-Path ".env.example") {
    $destEnv = Join-Path $releaseDir ".env"
    Copy-Item ".env.example" -Destination $destEnv -Force
    (Get-Item $destEnv).Attributes = 'Hidden'
    Write-Host "      Created default .env from .env.example (marked as Hidden)" -ForegroundColor Green
}

# The WhatsApp bot only replies to customers if the WHOLE sidecar ships:
#   index.js + package.json  - the bridge itself
#   node.exe                 - the runtime the bridge runs on
#   node_modules\            - express / ws / pino / @whiskeysockets/baileys.
#                              Without these the bridge throws "Cannot find
#                              package" on the first import and the AI goes mute.
#   auth_info_*\             - creds.json, i.e. the linked WhatsApp account.
#                              Without it the bot boots to a QR code instead of
#                              replying, and the venue has to re-scan every install.
#   whatsapp-agent-desktop.exe - the AI agent that generates and sends replies.
if (Test-Path "whatsapp_agent\index.js") {
    $destWa = Join-Path $releaseDir "whatsapp_agent"
    if (Test-Path $destWa) { Remove-Item -Recurse -Force $destWa -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $destWa | Out-Null

    foreach ($f in @("index.js", "package.json", "node.exe", "whatsapp-agent-desktop.exe")) {
        if (Test-Path "whatsapp_agent\$f") {
            Copy-Item "whatsapp_agent\$f" -Destination $destWa -Force
        }
    }
    if (Test-Path "whatsapp_agent\node_modules") {
        Copy-Item "whatsapp_agent\node_modules" -Destination $destWa -Recurse -Force
    } else {
        Write-Host "      (Warning) whatsapp_agent\node_modules is missing - the AI bridge WILL NOT START without it" -ForegroundColor Red
    }

    # Linked WhatsApp session(s).
    Get-ChildItem "whatsapp_agent" -Directory -Filter "auth_info_*" -ErrorAction SilentlyContinue | ForEach-Object {
        Copy-Item $_.FullName -Destination $destWa -Recurse -Force
        Write-Host "      Bundled linked WhatsApp session: $($_.Name)" -ForegroundColor Green
    }

    Write-Host "      Bundled WhatsApp AI sidecar" -ForegroundColor Green
}

# Embed the sidecar inside RMS-NATIVE.exe as well, so a machine that receives
# only the executable can still run the AI bot (it is unpacked automatically on
# first start). Excludes logs and the linked session, which stay on disk.
# The archive MUST live in cmd\native\binaries\ — that is the directory
# //go:embed binaries/* reads from.
$waArchive = Join-Path $rootDir "cmd\native\binaries\whatsapp_agent.zip"
if (Test-Path "whatsapp_agent") {
    $stageDir = Join-Path $env:TEMP "rms-wa-sidecar"
    if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir -ErrorAction SilentlyContinue }
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
    foreach ($f in @("index.js", "package.json", "node.exe", "whatsapp-agent-desktop.exe")) {
        if (Test-Path "whatsapp_agent\$f") { Copy-Item "whatsapp_agent\$f" -Destination $stageDir -Force }
    }
    if (Test-Path "whatsapp_agent\node_modules") {
        Copy-Item "whatsapp_agent\node_modules" -Destination $stageDir -Recurse -Force
    }
    if (Test-Path $waArchive) { Remove-Item -Force $waArchive }
    # Use .NET ZipFile/ZipArchive instead of PowerShell 5.1 Compress-Archive
    # (which drops node_modules/@scope packages) or Windows bsdtar 3.8.x (whose
    # zip data-descriptors trigger `zip: checksum error` in Go's archive/zip).
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::Open($waArchive, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        $stagePrefixLen = $stageDir.TrimEnd('\', '/').Length + 1
        foreach ($filePath in [System.IO.Directory]::GetFiles($stageDir, '*', [System.IO.SearchOption]::AllDirectories)) {
            $relEntry = $filePath.Substring($stagePrefixLen).Replace('\', '/')
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $filePath, $relEntry, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
        }
    }
    finally {
        $archive.Dispose()
    }
    Remove-Item -Recurse -Force $stageDir -ErrorAction SilentlyContinue
    $waMB = [math]::Round(((Get-Item $waArchive).Length / 1MB), 2)
    Write-Host "      Staged embedded WhatsApp sidecar archive: $waMB MB (recompiling to include it)" -ForegroundColor Green
    # The archive must exist BEFORE RMS-NATIVE.exe is compiled, because it is
    # pulled in by //go:embed binaries/*. Rebuild the main station now.
    go build -ldflags="-s -w" -o $serverExePath ./cmd/native
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Main Station recompile (with embedded WhatsApp sidecar) failed with exit code $LASTEXITCODE"
        exit $LASTEXITCODE
    }
    Copy-Item $serverExePath -Destination (Join-Path $releaseDir "RMS-NATIVE.exe") -Force
    $sSizeMB = [math]::Round(((Get-Item $serverExePath).Length / 1MB), 2)
    Write-Host "      RMS-NATIVE.exe rebuilt with embedded AI sidecar: $sSizeMB MB" -ForegroundColor Green
}

# Bundle Staff Training Manual & Operations Guide (.docx)
if (Test-Path "docs\UJ_Kitchen_User_Guide.docx") {
    Copy-Item "docs\UJ_Kitchen_User_Guide.docx" -Destination (Join-Path $releaseDir "UJ-Kitchen-POS-Staff-Training-Manual.docx") -Force
    Write-Host "      Bundled Staff Training Manual (UJ-Kitchen-POS-Staff-Training-Manual.docx)" -ForegroundColor Green
}

# 6. Generate Desktop Shortcuts & Installer
Write-Host "[6/6] Generating shortcut scripts and installer configuration..." -ForegroundColor Yellow

$scScript = @'
$WshShell = New-Object -ComObject WScript.Shell
$DesktopPath = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::Desktop)
$MainExe = Join-Path $PSScriptRoot "RMS-NATIVE.exe"
$ClientExe = Join-Path $PSScriptRoot "RMS-Client.exe"
$sc1 = $WshShell.CreateShortcut((Join-Path $DesktopPath "RMS POS (Main Station).lnk"))
$sc1.TargetPath = $MainExe
$sc1.WorkingDirectory = $PSScriptRoot
$sc1.Description = "RMS POS System - Main Server & Station"
$sc1.IconLocation = "$MainExe,0"
$sc1.Save()
if (Test-Path $ClientExe) {
    $sc2 = $WshShell.CreateShortcut((Join-Path $DesktopPath "RMS POS (Remote Register).lnk"))
    $sc2.TargetPath = $ClientExe
    $sc2.WorkingDirectory = $PSScriptRoot
    $sc2.Description = "RMS POS Remote Register Client"
    $sc2.IconLocation = "$ClientExe,0"
    $sc2.Save()
}
Write-Host "Desktop shortcuts created on Windows Desktop!" -ForegroundColor Green
'@

[System.IO.File]::WriteAllText((Join-Path $releaseDir "Create-Desktop-Shortcuts.ps1"), $scScript, [System.Text.Encoding]::UTF8)

$batScript = "@echo off`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0Create-Desktop-Shortcuts.ps1`"`r`npause"
[System.IO.File]::WriteAllText((Join-Path $releaseDir "Create-Desktop-Shortcuts.bat"), $batScript, [System.Text.Encoding]::ASCII)
Write-Host "      Created Create-Desktop-Shortcuts.bat" -ForegroundColor Green

# Check for Inno Setup compiler
$p86 = ${env:ProgramFiles(x86)}
$p64 = ${env:ProgramFiles}
$isccPaths = @(
    "iscc.exe",
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
    (Join-Path $p86 "Inno Setup 6\ISCC.exe"),
    (Join-Path $p64 "Inno Setup 6\ISCC.exe")
)

$foundIscc = $null
foreach ($p in $isccPaths) {
    if (Get-Command $p -ErrorAction SilentlyContinue) {
        $foundIscc = $p
        break
    } elseif (Test-Path $p) {
        $foundIscc = $p
        break
    }
}

if ($foundIscc) {
    Write-Host "      Found Inno Setup at: $foundIscc" -ForegroundColor Green
    Write-Host "      Compiling installer RMS-POS-Setup-v1.0.exe..." -ForegroundColor Yellow
    & $foundIscc (Join-Path $rootDir "packaging\RMS-Setup.iss")
    if ($LASTEXITCODE -eq 0) {
        Write-Host "      Windows Installer created at: release\RMS-POS-Setup-v1.0.exe" -ForegroundColor Green
    }
}

# 7. Create distribution ZIP archive on Desktop
$desktopDir = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::Desktop)
$zipOutPath = Join-Path $desktopDir "RMS-POS-Windows-v1.0.zip"
Write-Host "Creating distribution archive at: $zipOutPath ..." -ForegroundColor Yellow
if (Test-Path $zipOutPath) {
    Remove-Item -Force $zipOutPath
}
Compress-Archive -Path "$releaseDir\*" -DestinationPath $zipOutPath -CompressionLevel Optimal
$zipSizeMB = [math]::Round(((Get-Item $zipOutPath).Length / 1MB), 2)
Write-Host "      Distribution archive ready: $zipSizeMB MB" -ForegroundColor Green

# Also ensure APK is on Desktop for quick transfer
$desktopApk = Join-Path $desktopDir "RMS-POS-Android.apk"
$releaseApk = Join-Path $releaseDir "RMS-POS-Android.apk"
if (Test-Path $releaseApk) {
    Copy-Item $releaseApk -Destination $desktopApk -Force
}

Write-Host ""
Write-Host "=========================================================" -ForegroundColor Green
Write-Host "   COMPLETE RMS SUITE PACKAGED SUCCESSFULLY!             " -ForegroundColor Green
Write-Host "=========================================================" -ForegroundColor Green
Write-Host "Release Directory: $releaseDir" -ForegroundColor White
Write-Host "Desktop Zip:       $zipOutPath ($zipSizeMB MB)" -ForegroundColor White
Write-Host ""
Write-Host "Included in the package:" -ForegroundColor Cyan
Write-Host "  1. RMS-NATIVE.exe       -> Main POS Station & Backend (zero-console, native WebView2)" -ForegroundColor White
Write-Host "  2. RMS-Client.exe       -> Remote Windows Register / Station via Tunnel" -ForegroundColor White
Write-Host "  3. RMS-POS-Android.apk  -> Android Tablet / Mobile Waiter App via Tunnel" -ForegroundColor White
Write-Host "  4. .env                 -> Config file" -ForegroundColor White
Write-Host "  5. Shortcuts creator    -> Double click 'Create-Desktop-Shortcuts.bat'" -ForegroundColor White
Write-Host "=========================================================" -ForegroundColor Green
