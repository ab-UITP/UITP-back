$ErrorActionPreference = 'Stop'
$uitpBack = Split-Path -Parent $PSScriptRoot
$uitpFront = if ($env:UITP_FRONT_DIR) { $env:UITP_FRONT_DIR } else { Join-Path $uitpBack '../UITP-front' }
Push-Location -LiteralPath (Join-Path $uitpBack 'server')
& npm.cmd ci --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'Backend dependencies failed' }
Pop-Location
Push-Location -LiteralPath $uitpFront
& pnpm.cmd install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'Frontend dependencies failed' }
Pop-Location
Push-Location -LiteralPath $PSScriptRoot
& npm.cmd ci --ignore-scripts --no-audit --no-fund
if ($LASTEXITCODE -ne 0) { throw 'QA dependencies failed' }
& python -m venv .venv
& ./.venv/Scripts/python.exe -m pip install -r requirements-report.txt --disable-pip-version-check
if ($LASTEXITCODE -ne 0) { throw 'Report dependencies failed' }
Pop-Location
Push-Location -LiteralPath $uitpBack
& docker compose -f qa/docker-compose.qa.yml up -d --wait
if ($LASTEXITCODE -ne 0) { throw 'Start Docker Desktop and retry' }
Pop-Location
