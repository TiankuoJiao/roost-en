$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$dockerDirectory = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin'
if (Test-Path -LiteralPath $dockerDirectory) { $env:PATH = $dockerDirectory + ';' + $env:PATH }
if (-not (Test-Path -LiteralPath '.data/runtime.env')) { throw 'Runtime configuration is missing; no services were changed.' }
docker compose -f compose.infra.yaml -f compose.app.yaml --env-file .data/runtime.env stop
if ($LASTEXITCODE -ne 0) { throw 'Some services could not be stopped.' }
# Containers are stopped, not removed. All volumes and task history remain.
$agents = @(docker ps --filter 'label=roost-en.managed=agent-v1' --format '{{.ID}}')
if ($LASTEXITCODE -ne 0) { throw 'Could not list managed Agent containers.' }
foreach ($container in $agents) { if ($container -match '^[a-f0-9]{12,64}$') { docker stop $container | Out-Null } }
Write-Host 'Roost services stopped. Files, tasks, and settings are retained.'
