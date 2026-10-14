Write-Host "Building Go Backend (pure-Go SQLite)..."
go build -o server.exe ./cmd/server
Write-Host "Starting Go Backend..."
.\server.exe
