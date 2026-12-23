# Crashes and hangs of AMS Access that Windows recorded since a moment, as JSON.
param([Parameter(Mandatory)][long]$SinceUnixMs)
$ErrorActionPreference = 'Stop'
$since = [DateTimeOffset]::FromUnixTimeMilliseconds($SinceUnixMs).LocalDateTime
$filter = @{ LogName = 'Application'; StartTime = $since; ProviderName = 'Application Error', 'Application Hang' }
$events = @(Get-WinEvent -FilterHashtable $filter -ErrorAction SilentlyContinue |
    Where-Object { $_.Message -match 'ams-access' } |
    ForEach-Object { @{ at = $_.TimeCreated.ToString('o'); message = $_.Message } })
ConvertTo-Json -InputObject $events -Compress
