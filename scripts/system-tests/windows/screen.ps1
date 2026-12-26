# What the app shows, as Windows tells a screen reader, as JSON.
#
#   screen.ps1 -AppPid <process id> [-RevealId <id>] [-RevealName <name>]
#                      scrolls to that element first
#   screen.ps1 -Type <text>     types it, wherever the keyboard goes
#
# Places are physical pixels of the whole desktop.
param([int]$AppPid = 0, [string]$RevealId = '', [string]$RevealName = '', [string]$Type = '')
$ErrorActionPreference = 'Stop'

if ($Type) {
  Add-Type -AssemblyName System.Windows.Forms
  # These have a meaning of their own there.
  [System.Windows.Forms.SendKeys]::SendWait(($Type -replace '([+^%~(){}\[\]])', '{$1}'))
  exit 0
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
# Without this, a scaled display would give scaled places.
Add-Type -Namespace Screen -Name Native -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr context);'
[void][Screen.Native]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))

$element = [System.Windows.Automation.AutomationElement]
$kind = [System.Windows.Automation.ControlType]
$value = [System.Windows.Automation.ValuePattern]
$ofApp = [System.Windows.Automation.PropertyCondition]::new($element::ProcessIdProperty, $AppPid)
$window = $element::RootElement.FindAll('Children', $ofApp) |
  Where-Object { $_.Current.BoundingRectangle.Width -ge 600 } | Select-Object -First 1
if (-not $window) { throw "process $AppPid has no window" }

function Read-All {
  $cache = [System.Windows.Automation.CacheRequest]::new()
  foreach ($property in 'AutomationIdProperty', 'NameProperty', 'ControlTypeProperty', 'LocalizedControlTypeProperty', 'BoundingRectangleProperty', 'IsEnabledProperty', 'IsOffscreenProperty') {
    $cache.Add($element::$property)
  }
  $cache.Add($value::ValueProperty)
  $cache.AutomationElementMode = 'Full'
  $active = $cache.Activate()
  try { , $window.FindAll('Descendants', [System.Windows.Automation.Automation]::ControlViewCondition) }
  finally { $active.Dispose() }
}

$all = Read-All
if ($RevealId -or $RevealName) {
  $wanted = $all | Where-Object {
    if ($RevealId) { $_.Cached.AutomationId -eq $RevealId }
    else { $_.Cached.Name -eq $RevealName -and $_.Cached.ControlType -eq $kind::Button }
  } | Select-Object -First 1
  $scroll = $null
  if ($wanted -and $wanted.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) {
    $scroll.ScrollIntoView()
    Start-Sleep -Milliseconds 400
    $all = Read-All
  }
}

$roles = @{ $kind::Button.Id = 'button'; $kind::Edit.Id = 'field'; $kind::Hyperlink.Id = 'link'; $kind::Text.Id = 'text'; $kind::Document.Id = 'document' }
$address = $null
$seen = foreach ($one in $all) {
  $now = $one.Cached
  # An element that left the page while it was read has no kind any more.
  if ($null -eq $now.ControlType) { continue }
  if ($now.ControlType -eq $kind::Document -and -not $address) {
    $address = [string]$one.GetCachedPropertyValue($value::ValueProperty)
  }
  $place = $now.BoundingRectangle
  $empty = $place.IsEmpty
  @{
    id = $now.AutomationId; name = $now.Name
    # Windows has no role of its own for a heading, only a name for it.
    role = if ($now.LocalizedControlType -eq 'heading') { 'heading' } else { $roles[$now.ControlType.Id] ?? $now.ControlType.ProgrammaticName }
    x = if ($empty) { 0 } else { [int]$place.X }; y = if ($empty) { 0 } else { [int]$place.Y }
    width = if ($empty) { 0 } else { [int]$place.Width }; height = if ($empty) { 0 } else { [int]$place.Height }
    enabled = $now.IsEnabled; offscreen = $now.IsOffscreen
  }
}
@{ address = $address; elements = @($seen) } | ConvertTo-Json -Depth 4 -Compress
