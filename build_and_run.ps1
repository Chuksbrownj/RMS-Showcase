while (-not (Test-Path C:\msys64\ucrt64\bin\gcc.exe)) { Start-Sleep -Seconds 5 }
Write-Host "GCC Found. Building Rust Core..."
cd C:\Users\HP Zbook Studio\Desktop\RMS\RMS\epos_core
& "C:\Users\HP Zbook Studio\.cargo\bin\cargo.exe" build --release
Copy-Item .\target\release\epos_core.dll -Destination ..\cgo\lib\ -Force
Copy-Item .\target\release\epos_core.dll -Destination ..\ -Force
cd ..
Write-Host "Building Go Backend..."
$env:CGO_ENABLED="1"
$env:PATH="C:\msys64\ucrt64\bin;" + $env:PATH
go build -tags rust_bridge -o server.exe ./cmd/server
Write-Host "Starting Go Backend..."
.\server.exe
