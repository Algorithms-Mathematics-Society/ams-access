# Every trace an installation of AMS Access leaves, as JSON.
$ErrorActionPreference = 'Stop'
$roots = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
         'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
         'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
$entries = @($roots | Where-Object { Test-Path $_ } | Get-ChildItem |
    Where-Object { $_.GetValue('DisplayName') -eq 'AMS Access' } |
    ForEach-Object {
      @{ key = $_.PSChildName; version = $_.GetValue('DisplayVersion'); uninstall = $_.GetValue('UninstallString') }
    })

$folders = 'CommonDesktopDirectory', 'DesktopDirectory', 'CommonPrograms', 'Programs' |
  ForEach-Object { [Environment]::GetFolderPath($_) } | Where-Object { $_ }
$shortcuts = @($folders | Get-ChildItem -Recurse -Filter '*AMS Access*.lnk' -ErrorAction SilentlyContinue |
    ForEach-Object { $_.FullName } | Sort-Object -Unique)

$folder = Join-Path $env:ProgramFiles 'AMS Access'
$program = Join-Path $folder 'ams-access.exe'
# Without the check, -Recurse looks for a missing folder's name in all of Program Files.
$files = @(if (Test-Path -LiteralPath $folder) {
    Get-ChildItem -LiteralPath $folder -Recurse -File | ForEach-Object { $_.FullName }
  })
$run = Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -ErrorAction SilentlyContinue
[ordered]@{
  entries   = $entries
  shortcuts = $shortcuts
  files     = $files
  version   = if (Test-Path $program) { (Get-Item $program).VersionInfo.ProductVersion } else { $null }
  autostart = [bool]($run -and $run.GetValueNames() -contains 'AMS Access')
} | ConvertTo-Json -Depth 4 -Compress
