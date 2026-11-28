param([switch]$NoBuild)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$dockerDirectory = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\resources\bin'
if (Test-Path -LiteralPath $dockerDirectory) { $env:PATH = $dockerDirectory + ';' + $env:PATH }
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Docker Desktop is not installed or its command is unavailable.' }
docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
  $desktop = Join-Path $env:LOCALAPPDATA 'Programs\DockerDesktop\Docker Desktop.exe'
  if (-not (Test-Path -LiteralPath $desktop)) { $desktop = 'C:\Program Files\Docker\Docker\Docker Desktop.exe' }
  if (-not (Test-Path -LiteralPath $desktop)) { throw 'Start Docker Desktop, then run this script again.' }
  Start-Process -FilePath $desktop -WindowStyle Hidden
  $deadline = (Get-Date).AddMinutes(2)
  do {
    Start-Sleep -Seconds 2
    docker info --format '{{.ServerVersion}}' 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) { break }
  } while ((Get-Date) -lt $deadline)
  if ($LASTEXITCODE -ne 0) { throw 'Docker Desktop is not ready. Check its window and try again.' }
}
node scripts/configure-runtime.mjs
if ($LASTEXITCODE -ne 0) { throw 'Runtime settings could not be prepared.' }
$compose = @('compose','-f','compose.infra.yaml','-f','compose.app.yaml','--env-file','.data/runtime.env')
if (-not $NoBuild) {
  docker build -f sandbox/Dockerfile -t roost-en-agent:0.1 .
  if ($LASTEXITCODE -ne 0) { throw 'Agent image build failed.' }
  & docker @compose build
  if ($LASTEXITCODE -ne 0) { throw 'Application build failed.' }
}
& docker @compose up -d --wait --wait-timeout 180
if ($LASTEXITCODE -ne 0) { throw 'Some services did not become healthy. Run docker compose ps and inspect the affected service.' }
Write-Host 'Roost is running. Open http://127.0.0.1:3101. The access password is saved in .data/ACCESS.txt.'
