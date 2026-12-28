$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $projectRoot
try {
    function New-LocalSecret {
        $secretBytes = New-Object byte[] 32
        $random = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $random.GetBytes($secretBytes) } finally { $random.Dispose() }
        return -join ($secretBytes | ForEach-Object { $_.ToString('x2') })
    }
    if (-not (Test-Path -LiteralPath '.env')) {
        $databaseSecret = New-LocalSecret
        $envLines = @(
            "POSTGRES_PASSWORD=$databaseSecret",
            'WEB_PORT=8089', 'API_PORT=4009', 'DB_PORT=5549',
            "DATABASE_URL=postgresql://marketplace:${databaseSecret}@localhost:5549/marketplace"
        )
        [IO.File]::WriteAllLines((Join-Path $projectRoot '.env'), $envLines, [Text.UTF8Encoding]::new($false))
        Write-Host 'Local configuration created.'
    }
    $configuration = [IO.File]::ReadAllText((Join-Path $projectRoot '.env'))
    if ($configuration -notmatch '(?m)^JWT_SECRET=.+$') {
        $configuration = [regex]::Replace($configuration, '(?m)^JWT_SECRET=\s*$', '')
        $configuration = $configuration.TrimEnd() + "`nJWT_SECRET=$(New-LocalSecret)`n"
        [IO.File]::WriteAllText((Join-Path $projectRoot '.env'), $configuration, [Text.UTF8Encoding]::new($false))
        Write-Host 'Missing local JWT secret generated; existing settings preserved.'
    }
    if ($configuration -notmatch '(?m)^APP_DATABASE_PASSWORD=.+$') {
        $configuration = [regex]::Replace($configuration, '(?m)^APP_DATABASE_PASSWORD=\s*$', '')
        $configuration = $configuration.TrimEnd() + "`nAPP_DATABASE_PASSWORD=$(New-LocalSecret)`n"
        [IO.File]::WriteAllText((Join-Path $projectRoot '.env'), $configuration, [Text.UTF8Encoding]::new($false))
        Write-Host 'Separate runtime database secret generated; existing settings preserved.'
    }
    docker compose up -d --build --wait --wait-timeout 120
    if ($LASTEXITCODE -ne 0) { throw 'Docker startup failed. Check: docker compose logs --tail=100' }
    Write-Host 'Marketplace: http://127.0.0.1:8089 (default WEB_PORT)'
} finally {
    Pop-Location
}
