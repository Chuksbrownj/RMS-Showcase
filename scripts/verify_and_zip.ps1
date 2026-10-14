$ErrorActionPreference = "Stop"

function Get-Subsystem([string]$filePath) {
    $fs = [System.IO.File]::OpenRead($filePath)
    $br = New-Object System.IO.BinaryReader($fs)
    $fs.Seek(0x3C, [System.IO.SeekOrigin]::Begin) | Out-Null
    $peOffset = $br.ReadInt32()
    $fs.Seek($peOffset + 24 + 68, [System.IO.SeekOrigin]::Begin) | Out-Null
    $subsystem = $br.ReadUInt16()
    $fs.Close()
    return $subsystem
}

function Set-SubsystemToGui([string]$filePath) {
    $fs = [System.IO.File]::Open($filePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite)
    $br = New-Object System.IO.BinaryReader($fs)
    $fs.Seek(0x3C, [System.IO.SeekOrigin]::Begin) | Out-Null
    $peOffset = $br.ReadInt32()
    $subsystemOffset = $peOffset + 24 + 68
    $fs.Seek($subsystemOffset, [System.IO.SeekOrigin]::Begin) | Out-Null
    $oldSubsystem = $br.ReadUInt16()
    
    if ($oldSubsystem -ne 2) {
        $fs.Seek($subsystemOffset, [System.IO.SeekOrigin]::Begin) | Out-Null
        $bw = New-Object System.IO.BinaryWriter($fs)
        $bw.Write([uint16]2) # 2 = IMAGE_SUBSYSTEM_WINDOWS_GUI
        $bw.Flush()
        Write-Host "Patched $filePath subsystem: $oldSubsystem -> 2 (GUI)" -ForegroundColor Green
    } else {
        Write-Host "$filePath is already subsystem 2 (GUI)" -ForegroundColor Cyan
    }
    $fs.Close()
}

$releaseDir = "c:\Users\Administrator\Desktop\RMS\release\RMS-POS-v1.0"
$posExe = Join-Path $releaseDir "RMS-POS.exe"
$clientExe = Join-Path $releaseDir "RMS-Client.exe"

Write-Host "Checking Release executables..."
Set-SubsystemToGui $posExe
Set-SubsystemToGui $clientExe

Write-Host "RMS-POS.exe Subsystem: " (Get-Subsystem $posExe)
Write-Host "RMS-Client.exe Subsystem: " (Get-Subsystem $clientExe)

# Recreate desktop zip
$zipPath = "C:\Users\Administrator\Desktop\RMS-POS-Windows-v1.0.zip"
Write-Host "Updating zip archive: $zipPath ..." -ForegroundColor Yellow
if (Test-Path $zipPath) {
    Remove-Item -Force $zipPath
}

Compress-Archive -Path "$releaseDir\*" -DestinationPath $zipPath -CompressionLevel Optimal
Write-Host "Zip package created successfully! Size: " ((Get-Item $zipPath).Length / 1MB).ToString("0.00") "MB" -ForegroundColor Green
