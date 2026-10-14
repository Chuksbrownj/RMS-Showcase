Set-Location "$PSScriptRoot"
go build -o server_fixed.exe ./cmd/server
if ($LASTEXITCODE -ne 0) {
    Write-Error "Build failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}
Write-Host "Build succeeded"
