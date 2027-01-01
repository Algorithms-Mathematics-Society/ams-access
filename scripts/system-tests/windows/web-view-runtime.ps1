# The WebView2 of this computer, as JSON: its version, or null. With -Remove it
# is taken away first. Only for a throwaway machine.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$client = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
# The places where the installer of the app looks.
$places = "HKLM:\SOFTWARE\WOW6432Node\$client", "HKCU:\SOFTWARE\$client"

function Get-Version {
  foreach ($place in $places) {
    $version = (Get-ItemProperty -Path $place -Name pv -ErrorAction SilentlyContinue).pv
    if ($version -and $version -ne '0.0.0.0') { return $version }
  }
}

$ended = @()
if ($Remove) {
  Get-Process msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  $root = Join-Path ${env:ProgramFiles(x86)} 'Microsoft\EdgeWebView\Application'
  foreach ($setup in @(Get-ChildItem -Path $root -Recurse -Filter setup.exe -ErrorAction SilentlyContinue)) {
    $options = '--uninstall', '--msedgewebview', '--system-level', '--force-uninstall'
    $ended += (Start-Process -FilePath $setup.FullName -ArgumentList $options -Wait -PassThru).ExitCode
  }
}
@{ version = Get-Version; ended = $ended } | ConvertTo-Json -Compress
