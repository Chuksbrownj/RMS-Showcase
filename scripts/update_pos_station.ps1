<#
.SYNOPSIS
    Upgrades an installed RMS POS station in place, without touching its data.

.DESCRIPTION
    Run this on the EPOS machine, as Administrator, with the new
    RMS-POS-Setup-v1.0.exe already copied over.

    What it does, in order:
      1. Finds the running RMS processes that live in the install folder and
         stops them, so no file is half-written and the installer can replace
         the executables.
      2. Copies the database (rms_local.db + its -wal and -shm), .env and the
         linked WhatsApp session into a timestamped backup folder.
      3. Runs the installer. The installer ships only executables, so the
         database, .env, backups\, media\ and the linked WhatsApp session are
         left exactly as they are.
      4. Verifies the database is still there and .env is byte-identical, then
         restarts whichever station was running before.

    It never deletes anything. Re-running it is safe.

.PARAMETER InstallDir
    The installed folder. Default: C:\Program Files\RMS POS System

.PARAMETER InstallerPath
    The new setup executable. Default: ..\bin\RMS-POS-Setup-v1.0.exe

.PARAMETER BackupRoot
    Where backups are written. Default: C:\Users\Public\Documents\RMS-Backups

.PARAMETER IncludeMedia
    Also copy the media\ folder (payment receipt screenshots). Can be large.

.PARAMETER Silent
    Run the installer unattended. Without this the normal wizard opens so the
    same components can be confirmed.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\scripts\update_pos_station.ps1

.EXAMPLE
    .\scripts\update_pos_station.ps1 -Silent -IncludeMedia
#>
[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:ProgramFiles 'RMS POS System'),
    [string]$InstallerPath = (Join-Path $PSScriptRoot '..\bin\RMS-POS-Setup-v1.0.exe'),
    [string]$BackupRoot = (Join-Path $env:PUBLIC 'Documents\RMS-Backups'),
    [switch]$IncludeMedia,
    [switch]$Silent
)

$ErrorActionPreference = 'Stop'

function Write-Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Write-Ok($text) { Write-Host "   $text" -ForegroundColor Green }
function Write-Warn($text) { Write-Host "   $text" -ForegroundColor Yellow }

# ── 0. Preconditions ─────────────────────────────────────────────────────────

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this as Administrator: the station lives under Program Files and the installer needs elevation.'
}

$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$InstallerPath = [System.IO.Path]::GetFullPath($InstallerPath)

if (-not (Test-Path $InstallDir)) { throw "No RMS install found at $InstallDir" }
if (-not (Test-Path $InstallerPath)) { throw "Installer not found at $InstallerPath" }

Write-Step "Upgrading $InstallDir"
Write-Ok "Installer: $InstallerPath"

# ── 1. Stop the station ──────────────────────────────────────────────────────

Write-Step 'Stopping the station'

$running = @()
foreach ($proc in (Get-Process -ErrorAction SilentlyContinue)) {
    $path = $null
    try { $path = $proc.Path } catch { continue }
    if ($path -and $path.StartsWith($InstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        $running += $proc
    }
}

$stationExe = $null
foreach ($proc in $running) {
    # The two the operator actually launches; remembered so the same one comes
    # back afterwards.
    if ($proc.ProcessName -in @('RMS-NATIVE', 'rms-native-standalone')) {
        $stationExe = $proc.ProcessName + '.exe'
    }
}

if ($running.Count -eq 0) {
    Write-Warn 'Nothing was running.'
} else {
    foreach ($proc in $running) {
        try {
            Stop-Process -Id $proc.Id -Force -ErrorAction Stop
            Write-Ok "Stopped $($proc.ProcessName) (pid $($proc.Id))"
        } catch {
            Write-Warn "Could not stop $($proc.ProcessName) (pid $($proc.Id)): $($_.Exception.Message)"
        }
    }
    if ($stationExe) { Write-Ok "Will restart $stationExe afterwards" }
}

# Give the operating system a moment to release the file handles, otherwise the
# installer cannot replace a locked executable.
Start-Sleep -Seconds 3

$leftover = @()
foreach ($proc in (Get-Process -ErrorAction SilentlyContinue)) {
    $path = $null
    try { $path = $proc.Path } catch { continue }
    if ($path -and $path.StartsWith($InstallDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        $leftover += $proc.ProcessName
    }
}
if ($leftover.Count -gt 0) {
    throw "These are still running and would block the installer: $($leftover -join ', '). Close the RMS window and run this again."
}

# ── 2. Back up the data ──────────────────────────────────────────────────────

Write-Step 'Backing up the data'

$stamp = Get-Date -Format 'yyyyMMdd_HHmmss'
$backupDir = Join-Path $BackupRoot "pre-update-$stamp"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

# The .db, its -wal and -shm belong together: copying the .db alone can lose the
# most recent orders, which is exactly the data this protects.
$dataFiles = @('rms_local.db', 'rms_local.db-wal', 'rms_local.db-shm', '.env')
$copied = @()
foreach ($name in $dataFiles) {
    $src = Join-Path $InstallDir $name
    if (Test-Path $src) {
        Copy-Item -LiteralPath $src -Destination (Join-Path $backupDir $name) -Force
        $copied += $name
    }
}

$envBefore = $null
$envPath = Join-Path $InstallDir '.env'
if (Test-Path $envPath) { $envBefore = (Get-FileHash -LiteralPath $envPath -Algorithm SHA256).Hash }

# The linked WhatsApp account: without it every install has to re-scan the QR.
$agentDir = Join-Path $InstallDir 'whatsapp_agent'
if (Test-Path $agentDir) {
    Get-ChildItem $agentDir -Directory -Filter 'auth_info_*' -ErrorAction SilentlyContinue | ForEach-Object {
        Copy-Item $_.FullName -Destination (Join-Path $backupDir $_.Name) -Recurse -Force
        $copied += "whatsapp_agent\$($_.Name)"
    }
}

if ($IncludeMedia) {
    $mediaDir = Join-Path $InstallDir 'media'
    if (Test-Path $mediaDir) {
        Copy-Item $mediaDir -Destination (Join-Path $backupDir 'media') -Recurse -Force
        $copied += 'media\'
    }
}

$dbPath = Join-Path $InstallDir 'rms_local.db'
$dbSizeBefore = if (Test-Path $dbPath) { (Get-Item $dbPath).Length } else { 0 }

if (Test-Path $dbPath) {
    Write-Ok "Database copied ($([math]::Round($dbSizeBefore / 1KB, 1)) KB)"
} else {
    Write-Warn 'No rms_local.db found — this station may be a remote client, not the main station.'
}
Write-Ok "Backup: $backupDir"
Write-Ok ($copied -join ', ')

# ── 3. Install the new build ─────────────────────────────────────────────────

Write-Step 'Running the installer'

$installerArgs = @('/CLOSEAPPLICATIONS', '/NORESTART')
if ($Silent) { $installerArgs += @('/SILENT', '/SUPPRESSMSGBOXES') }

$install = Start-Process -FilePath $InstallerPath -ArgumentList $installerArgs -Wait -PassThru
if ($install.ExitCode -ne 0) {
    throw "Installer exited with code $($install.ExitCode). Your data is backed up at $backupDir."
}
Write-Ok 'Installer finished'

# ── 4. Verify the data survived ──────────────────────────────────────────────

Write-Step 'Verifying'

if (-not (Test-Path $dbPath)) {
    throw "rms_local.db is missing after the install. Restore it from $backupDir before starting the station."
}
$dbSizeAfter = (Get-Item $dbPath).Length
Write-Ok "Database still in place ($([math]::Round($dbSizeAfter / 1KB, 1)) KB)"

if ($envBefore) {
    $envAfter = (Get-FileHash -LiteralPath $envPath -Algorithm SHA256).Hash
    if ($envAfter -ne $envBefore) {
        Write-Warn 'WARNING: .env changed. The installer only writes it when it is missing, so check it before going live.'
        Write-Warn "Original copy: $(Join-Path $backupDir '.env')"
    } else {
        Write-Ok '.env unchanged (config and secrets preserved)'
    }
}

# ── 5. Bring the station back ────────────────────────────────────────────────

Write-Step 'Restarting'

if ($stationExe) {
    $exe = Join-Path $InstallDir $stationExe
    if (Test-Path $exe) {
        Start-Process -FilePath $exe -WorkingDirectory $InstallDir
        Write-Ok "Started $stationExe"
    }
} else {
    Write-Warn 'No station was running before. Start it from the desktop shortcut when ready.'
}

Write-Host @"

Done.

  Backup:   $backupDir
  Rollback: close RMS, then copy rms_local.db, rms_local.db-wal, rms_local.db-shm
            and .env from that folder back into $InstallDir
            and reinstall the previous setup.

Check before handing the till back:
  - log in, and confirm Pending Bills still lists the open tables
  - open Inventory: item counts and prices as they were
  - open Staff: same employees and roles
  - place one test delivery order through Checkout
"@ -ForegroundColor Gray
