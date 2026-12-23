# Start the ai-2b2t PC runner in the background (idempotent).
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = $env:DSH_NODE
if (-not $node) { $node = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $node) { throw 'node.exe not found' }
$existing = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'src[\\/]index\.js' }
if ($existing) {
  Write-Host "ai2b2t runner already running (pid $($existing.ProcessId -join ','))"
  exit 0
}
New-Item -ItemType Directory -Force -Path (Join-Path $root 'logs\runner') | Out-Null
$p = Start-Process -FilePath $node -ArgumentList 'src/index.js' `
  -WorkingDirectory (Join-Path $root 'runner') -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $root 'logs\runner\stdout.log') `
  -RedirectStandardError (Join-Path $root 'logs\runner\stderr.log')
Write-Host "ai2b2t runner started (pid $($p.Id))"
