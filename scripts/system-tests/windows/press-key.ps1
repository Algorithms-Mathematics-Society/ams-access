# Press F24, a key no program uses, and say what Windows makes of it.
#   shortcut: it triggers a shortcut that is registered for it. Windows looks
#             for shortcuts (Alt+Tab, Win+D and those of programs) only after
#             every keyboard hook has let the key pass, so this is the answer to
#             "did it get through".
#   heldDown: GetAsyncKeyState counts it as held down.
# Three presses, because Windows gives up on a hook that answers too late.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class KeyPress {
    [StructLayout(LayoutKind.Sequential)]
    struct Message { public IntPtr window; public uint id; public IntPtr wide, narrow; public uint time; public int x, y; }

    [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32.dll")] static extern bool PeekMessage(out Message message, IntPtr window, uint first, uint last, uint remove);
    [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);

    const byte F24 = 0x87;
    const uint Release = 2, Hotkey = 0x0312;

    // Registering a shortcut and reading its messages must happen on one thread.
    public static List<string> Press(int times) {
        var answers = new List<string>();
        if (!RegisterHotKey(IntPtr.Zero, 1, 0, F24))
            throw new Exception("RegisterHotKey: error " + Marshal.GetLastWin32Error());
        try {
            for (int i = 0; i < times; i++) {
                keybd_event(F24, 0, 0, UIntPtr.Zero);
                Thread.Sleep(300);
                bool held = (GetAsyncKeyState(F24) & 0x8000) != 0;
                keybd_event(F24, 0, Release, UIntPtr.Zero);
                Thread.Sleep(50);
                bool shortcut = false;
                Message message;
                while (PeekMessage(out message, IntPtr.Zero, Hotkey, Hotkey, 1)) shortcut = true;
                answers.Add((shortcut ? "shortcut" : "") + "," + (held ? "held" : ""));
            }
        } finally { UnregisterHotKey(IntPtr.Zero, 1); }
        return answers;
    }
}
'@
$presses = @([KeyPress]::Press(3) | ForEach-Object {
  $shortcut, $held = $_ -split ','
  @{ shortcut = [bool]$shortcut; heldDown = [bool]$held }
})
@{ presses = $presses } | ConvertTo-Json -Compress -Depth 3
