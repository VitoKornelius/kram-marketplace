$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $projectRoot
try {
    $adminEmail = Read-Host 'New local administrator email'
    $adminFirstName = Read-Host 'First name'
    $adminLastName = Read-Host 'Last name'
    $adminPassword = Read-Host 'Password (12-128 characters)' -AsSecureString
    $credential = [PSCredential]::new($adminEmail, $adminPassword)
    $payload = @{ email = $adminEmail; firstName = $adminFirstName; lastName = $adminLastName; password = $credential.GetNetworkCredential().Password } | ConvertTo-Json -Compress
    $payload | docker compose exec -T -e ALLOW_LOCAL_ADMIN_BOOTSTRAP=true api node dist/auth/bootstrap-admin.js
    if ($LASTEXITCODE -ne 0) { throw 'Local administrator was not created.' }
} finally {
    $payload = $null
    $credential = $null
    $adminPassword = $null
    Pop-Location
}
