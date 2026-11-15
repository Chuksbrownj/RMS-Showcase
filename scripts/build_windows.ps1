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

# Build identity. The version is kept in one place for EXE metadata and the
# in-app support bundle. Override with $env:RMS_VERSION if needed.
$appVersion = "1.0.0"
if ($env:RMS_VERSION) {
    $appVersion = ($env:RMS_VERSION).Trim()
}
elseif (Test-Path "VERSION") {
    $appVersion = (Get-Content "VERSION" -Raw).Trim()
}
if ($appVersion -match '^\d+\.\d+\.\d+$') {
    $winresVersion = "$appVersion.0"
}
elseif ($appVersion -match '^\d+\.\d+\.\d+\.\d+$') {
    $winresVersion = $appVersion
}
else {
    $winresVersion = "1.0.0.0"
}
$buildTime = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
$gitCommit = "dev"
try {
    $gitCommit = (git rev-parse --short HEAD 2>$null)
    if ([string]::IsNullOrWhiteSpace($gitCommit)) { $gitCommit = "dev" }
}
catch {
    $gitCommit = "dev"
}
$gitCommit = $gitCommit.Trim()

function New-WinresResources {
    param(
        [string]$JsonPath,
        [string]$OutPrefix
    )
    if (-not (Test-Path $JsonPath)) {
        Write-Warning "Resource manifest not found: $JsonPath"
        return
    }
    $oldPreference = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $goWinres = (Get-Command go-winres -ErrorAction SilentlyContinue)
        if (-not $goWinres) {
            $userGoWinres = Join-Path $env:USERPROFILE "go\bin\go-winres.exe"
            if (Test-Path $userGoWinres) { $goWinres = $userGoWinres }
        }
        if ($goWinres) {
            & $goWinres make --in $JsonPath --out $OutPrefix --arch amd64 --file-version $winresVersion --product-version $winresVersion
        } else {
            go run github.com/tc-hib/go-winres@v0.3.3 make --in $JsonPath --out $OutPrefix --arch amd64 --file-version $winresVersion --product-version $winresVersion
        }
        if ($LASTEXITCODE -ne 0) {
            Write-Warning "go-winres failed for $JsonPath (exit $LASTEXITCODE); using existing .syso if present."
        }
    }
    catch {
        Write-Warning "go-winres failed for ${JsonPath}: $($_.Exception.Message)"
    }
    finally {
        $ErrorActionPreference = $oldPreference
    }
}

Write-Host "Build identity: version=$appVersion commit=$gitCommit built=$buildTime" -ForegroundColor Gray
New-WinresResources (Join-Path $rootDir "cmd\client\winres\winres.json") (Join-Path $rootDir "cmd\client\rsrc")
New-WinresResources (Join-Path $rootDir "cmd\native\winres\winres.json") (Join-Path $rootDir "cmd\native\rsrc")

# Keep embedded WhatsApp bridge sidecar (cmd\native\binaries\whatsapp_agent.zip) and bin\whatsapp_agent\index.js in sync with whatsapp_agent\index.js
$waBridgeSrc = Join-Path $rootDir "whatsapp_agent\index.js"
$waSidecarZip = Join-Path $rootDir "cmd\native\binaries\whatsapp_agent.zip"
if ((Test-Path $waBridgeSrc) -and (Test-Path $waSidecarZip)) {
    Write-Host "Syncing whatsapp_agent\index.js into embedded sidecar archive..." -ForegroundColor Gray
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::Open($waSidecarZip, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        $existing = $zip.Entries | Where-Object { $_.FullName -eq "index.js" }
        foreach ($e in @($existing)) { $e.Delete() }
        [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $waBridgeSrc, "index.js", [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
    }
    finally {
        $zip.Dispose()
    }
}
if ((Test-Path $waBridgeSrc) -and (Test-Path "bin\whatsapp_agent")) {
    Copy-Item $waBridgeSrc "bin\whatsapp_agent\index.js" -Force
}

Write-Host "[1/6] Compiling RMS-NATIVE.exe (server console visible on screen)..." -ForegroundColor Yellow
go build -ldflags="-s -w" -o "bin\RMS-NATIVE.exe" ./cmd/native

if ($LASTEXITCODE -ne 0) {
    Write-Error "RMS-NATIVE build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[2/6] Compiling rms-native-standalone.exe (server runs hidden, no console window)..." -ForegroundColor Yellow
go build -ldflags="-H windowsgui -s -w" -o "bin\rms-native-standalone.exe" ./cmd/native

if ($LASTEXITCODE -ne 0) {
    Write-Error "rms-native-standalone build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[3/6] Compiling client.exe (subsystem: windowsgui, no server/console window showing)..." -ForegroundColor Yellow
$clientLdflags = "-H windowsgui -s -w -X main.appVersion=$appVersion -X main.buildCommit=$gitCommit -X main.buildTime=$buildTime"
go build -ldflags="$clientLdflags" -o "bin\client.exe" ./cmd/client

if ($LASTEXITCODE -ne 0) {
    Write-Error "client.exe build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}
Copy-Item "bin\client.exe" "bin\RMS-Client.exe" -Force

Write-Host "[4/6] Compiling rms-server.exe (headless dedicated server)..." -ForegroundColor Yellow
go build -ldflags="-s -w" -o "bin\rms-server.exe" ./cmd/server

if ($LASTEXITCODE -ne 0) {
    Write-Error "rms-server build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host "[5/6] Compiling Android APK for low-end tablets and EPOS handhelds..." -ForegroundColor Yellow
$assetsDir = Join-Path $rootDir "RMSWrapper\Assets"
$frontendDir = Join-Path $rootDir "frontend"
if (-not (Test-Path $assetsDir)) {
    New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null
}
robocopy $frontendDir $assetsDir /MIR /XF embed.go /NJH /NJS /NDL /NC /NS | Out-Null
dotnet build RMSWrapper\RMSWrapper.csproj -c Release | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Error "Android APK build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

$apkCandidates = @(
    "RMSWrapper\bin\Release\net10.0-android\com.companyname.RMSWrapper-Signed.apk",
    "RMSWrapper\bin\Release\net10.0-android\publish\com.companyname.RMSWrapper-Signed.apk",
    "RMSWrapper\bin\Release\net10.0-android\android-arm64\publish\com.companyname.RMSWrapper-Signed.apk"
)

$freshApk = $apkCandidates |
    Where-Object { Test-Path $_ } |
    ForEach-Object { Get-Item $_ } |
    Sort-Object LastWriteTimeUtc -Descending |
    Select-Object -First 1

$apkFound = $false
if ($freshApk) {
    $apk = $freshApk.FullName
    Copy-Item $apk "bin\RMS-POS-Android.apk" -Force
    Copy-Item $apk "bin\RMS-SmartPOS-Latest.apk" -Force
    Copy-Item $apk "RMS-POS-Android.apk" -Force
    Copy-Item $apk "bin\com.companyname.RMSWrapper-Signed.apk" -Force
    Copy-Item $apk "bin\RMSWrapper.apk" -Force
    $apkSizeMB = [math]::Round(((Get-Item "bin\RMS-POS-Android.apk").Length / 1MB), 2)
    Write-Host "      Bundled Android APK to bin\RMS-POS-Android.apk ($apkSizeMB MB)" -ForegroundColor Green
    $apkFound = $true
}

if (-not $apkFound) {
    Write-Warning "Android APK file not found to copy to bin\"
}

Write-Host "[6/6] Compiling Inno Setup Windows Installer..." -ForegroundColor Yellow
$isccPaths = @(
    "iscc.exe",
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
    (Join-Path ${env:ProgramFiles} "Inno Setup 6\ISCC.exe"),
    (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe")
)
$foundIscc = $null
foreach ($p in $isccPaths) {
    if (Get-Command $p -ErrorAction SilentlyContinue) { $foundIscc = $p; break }
    elseif (Test-Path $p) { $foundIscc = $p; break }
}
if ($foundIscc) {
    & $foundIscc "packaging\RMS-Setup.iss"
    if (Test-Path "release\RMS-POS-Setup-v1.0.exe") {
        Copy-Item "release\RMS-POS-Setup-v1.0.exe" "bin\RMS-POS-Setup-v1.0.exe" -Force
        $setupSizeMB = [math]::Round(((Get-Item "bin\RMS-POS-Setup-v1.0.exe").Length / 1MB), 2)
        Write-Host "      Windows Installer created at bin\RMS-POS-Setup-v1.0.exe ($setupSizeMB MB)" -ForegroundColor Green
    }
}
else {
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

