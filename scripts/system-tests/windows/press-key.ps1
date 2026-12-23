# Press F24, a key no program acts on, and say whether it got through to Windows.
# A keyboard hook that swallows the key keeps Windows from ever seeing it down.
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Native -Name Keyboard -MemberDefinition @'
[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
[DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
'@
$F24 = 0x87
$RELEASE = 2
[Native.Keyboard]::keybd_event($F24, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 300
$down = ([Native.Keyboard]::GetAsyncKeyState($F24) -band 0x8000) -ne 0
[Native.Keyboard]::keybd_event($F24, 0, $RELEASE, [UIntPtr]::Zero)
@{ reached = $down } | ConvertTo-Json -Compress
