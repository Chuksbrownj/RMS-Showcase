Write-Host "Building Rust Core..."
cd C:\Users\HP Zbook Studio\Desktop\RMS\RMS\epos_core
$env:PATH="C:\mingw64\bin;" + $env:PATH
& "C:\Users\HP Zbook Studio\.cargo\bin\cargo.exe" build --release
Copy-Item .\target\release\epos_core.dll -Destination ..\cgo\lib\ -Force
Copy-Item .\target\release\epos_core.dll -Destination ..\ -Force
cd ..
Write-Host "Building Go Backend..."
$env:CGO_ENABLED="1"
go build -tags rust_bridge -o server.exe ./cmd/server
Write-Host "Starting Go Backend..."
.\server.exe
