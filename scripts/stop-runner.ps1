# Stop the ai-2b2t PC runner and any MCC children it started.
$ErrorActionPreference = 'SilentlyContinue'
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'src[\\/]index\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Get-Process MinecraftClient -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.Id -Force }
Write-Host 'ai2b2t runner stopped'
