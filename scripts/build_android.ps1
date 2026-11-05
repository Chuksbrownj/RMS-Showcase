# scripts/build_android.ps1
# Compiles the embedded Smart APK with multi-ABI support (ARM, ARM64, x86, x64)
# and places the signed APK into bin/ and root directory.

$ErrorActionPreference = "Stop"

Write-Host "=========================================================" -ForegroundColor Cyan
Write-Host "       RMS Smart POS -- Embedded Android APK Build        " -ForegroundColor Cyan
Write-Host "=========================================================" -ForegroundColor Cyan

$rootDir = Split-Path -Parent $PSScriptRoot
Set-Location $rootDir

$assetsDir = Join-Path $rootDir "RMSWrapper\Assets"
$frontendDir = Join-Path $rootDir "frontend"
$binDir = Join-Path $rootDir "bin"

# 1. Sync Frontend Assets to RMSWrapper/Assets
Write-Host "[1/3] Synchronizing frontend assets to APK bundle..." -ForegroundColor Yellow
if (-not (Test-Path $assetsDir)) {
    New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null
}
robocopy $frontendDir $assetsDir /MIR /XF embed.go /NJH /NJS /NDL /NC /NS
Write-Host "      Frontend assets synchronized." -ForegroundColor Green

# 2. Compile Release APK with MSBuild / dotnet
Write-Host "[2/3] Compiling Release APK (net10.0-android, TrimMode=full)..." -ForegroundColor Yellow
$projectPath = Join-Path $rootDir "RMSWrapper\RMSWrapper.csproj"
dotnet build $projectPath -c Release
if ($LASTEXITCODE -ne 0) {
    Write-Error "Android build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

# 3. Locate and deploy signed APK
Write-Host "[3/3] Locating and deploying signed APK..." -ForegroundColor Yellow
$signedCandidates = @(
    (Join-Path $rootDir "RMSWrapper\bin\Release\net10.0-android\com.companyname.RMSWrapper-Signed.apk"),
    (Join-Path $rootDir "RMSWrapper\bin\Release\net10.0-android\publish\com.companyname.RMSWrapper-Signed.apk")
)

$foundApk = $null
foreach ($cand in $signedCandidates) {
    if (Test-Path $cand) {
        $foundApk = $cand
        break
    }
}

if (-not $foundApk) {
    Write-Error "Could not locate signed APK in RMSWrapper\bin\Release\net10.0-android!"
    exit 1
}

if (-not (Test-Path $binDir)) {
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
}

$target1 = Join-Path $binDir "RMS-SmartPOS-Latest.apk"
$target2 = Join-Path $binDir "RMS-POS-Android.apk"
$target3 = Join-Path $rootDir "RMS-POS-Android.apk"

Copy-Item $foundApk -Destination $target1 -Force
Copy-Item $foundApk -Destination $target2 -Force
Copy-Item $foundApk -Destination $target3 -Force
Copy-Item $foundApk -Destination (Join-Path $binDir "com.companyname.RMSWrapper-Signed.apk") -Force
Copy-Item $foundApk -Destination (Join-Path $binDir "RMSWrapper.apk") -Force

$sizeMB = [math]::Round(((Get-Item $foundApk).Length / 1MB), 2)
Write-Host "=========================================================" -ForegroundColor Green
Write-Host " SUCCESS: Smart POS Embedded APK Built Successfully!     " -ForegroundColor Green
Write-Host " File: $target1 ($sizeMB MB)" -ForegroundColor Green
Write-Host " Also copied to: $target2 and $target3" -ForegroundColor Green
Write-Host " Multi-ABI: armeabi-v7a, arm64-v8a, x86, x86_64" -ForegroundColor Gray
Write-Host " To install via ADB: adb install -r `"$target1`"" -ForegroundColor Cyan
Write-Host "=========================================================" -ForegroundColor Green
