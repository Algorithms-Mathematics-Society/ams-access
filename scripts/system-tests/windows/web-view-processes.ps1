# Process ids of the web view that uses AMS Access's data folder, as JSON.
$ErrorActionPreference = 'Stop'
$processes = @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'" |
    Where-Object { $_.CommandLine -match 'com\.ams\.access' } |
    ForEach-Object { [int]$_.ProcessId })
ConvertTo-Json -InputObject $processes -Compress
