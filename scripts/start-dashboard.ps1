# Start the local ai-2b2t dashboard (read-only web UI + map).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = $env:DSH_NODE
if (-not $node) { $node = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $node) { throw 'node.exe not found; set DSH_NODE or add Node 22+ to PATH' }
$port = if ($env:AI2B2T_DASHBOARD_PORT) { $env:AI2B2T_DASHBOARD_PORT } else { '8899' }
$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'dashboard[\\/]server\.mjs' }
if ($existing) {
  Write-Host "ai2b2t dashboard already running (pid $($existing.ProcessId -join ',')): http://127.0.0.1:$port"
  exit 0
}
New-Item -ItemType Directory -Force -Path (Join-Path $root 'logs\dashboard') | Out-Null
$p = Start-Process -FilePath $node -ArgumentList 'dashboard/server.mjs' `
  -WorkingDirectory $root -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $root 'logs\dashboard\stdout.log') `
  -RedirectStandardError (Join-Path $root 'logs\dashboard\stderr.log')
Start-Sleep -Milliseconds 800
Write-Host "ai2b2t dashboard started (pid $($p.Id)): http://127.0.0.1:$port"
