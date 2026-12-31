# Press one key, as a keyboard does, and let it go: 116 is F5. With -Ctrl the
# control key is held meanwhile. Whoever has the keyboard gets it.
param(
  [Parameter(Mandatory)][ValidateRange(1, 254)][int]$Key,
  [switch]$Ctrl
)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Native -Name Keyboard -MemberDefinition @'
[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
[DllImport("user32.dll")] public static extern uint MapVirtualKey(uint key, uint kind);
'@
function Send-Key([int]$Code, [uint32]$Flags) {
  [Native.Keyboard]::keybd_event($Code, [Native.Keyboard]::MapVirtualKey($Code, 0), $Flags, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
}
if ($Ctrl) { Send-Key 0x11 0 }
try {
  Send-Key $Key 0
  Send-Key $Key 2
} finally { if ($Ctrl) { Send-Key 0x11 2 } }
'{"pressed":true}'
