# Use the pointer as a hand on a touchpad does, through SendInput, so that
# Windows, its hooks and the app treat it like a real device.
#   move         to X, Y
#   click        the left button at X, Y
#   right-click  the right button at X, Y
#   back         the button on the side of a mouse that goes back, at X, Y
#   forward      the other one on the side, at X, Y
#   drag         from X, Y to ToX, ToY with the left button held
#   scroll       at X, Y: Steps wheel turns of Delta (a mouse notch is 120, a
#                touchpad sends many smaller ones; below zero is down)
# Positions are physical pixels of the whole desktop. Prints where the pointer
# was, where it is now, and how many events Windows took of those sent.
param(
  [Parameter(Mandatory)][ValidateSet('move', 'click', 'right-click', 'back', 'forward', 'drag', 'scroll')][string]$Action,
  [Parameter(Mandatory)][int]$X,
  [Parameter(Mandatory)][int]$Y,
  [int]$ToX = 0,
  [int]$ToY = 0,
  [int]$Steps = 12,
  [int]$Delta = -15
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class Pointer {
    [StructLayout(LayoutKind.Sequential)] public struct Place { public int x, y; }
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int x, y, data; public uint flags, time; public UIntPtr extra; }
    // The mouse is the largest member of the union in INPUT, so it gives the size.
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Mouse mouse; }

    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Place place);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    const uint Moved = 0x0001, LeftDown = 0x0002, LeftUp = 0x0004, RightDown = 0x0008, RightUp = 0x0010;
    const uint SideDown = 0x0080, SideUp = 0x0100;
    const uint Wheel = 0x0800, WholeDesktop = 0x4000, Absolute = 0x8000;
    public static int Sent, Taken;

    // Without this, a scaled display would give and take scaled positions.
    public static void UsePhysicalPixels() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
    public static Place Now() { Place place; GetCursorPos(out place); return place; }

    static void Send(uint flags, int x, int y, int data) {
        var input = new Input();
        input.mouse.x = x; input.mouse.y = y; input.mouse.data = data; input.mouse.flags = flags;
        Sent++;
        Taken += (int)SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input)));
        Thread.Sleep(15);
    }
    static int Share(int position, int start, int length) {
        return (int)Math.Ceiling((position - start) * 65536.0 / length);
    }
    static void Put(double x, double y) {
        Send(Moved | Absolute | WholeDesktop,
            Share((int)Math.Round(x), GetSystemMetrics(76), GetSystemMetrics(78)),
            Share((int)Math.Round(y), GetSystemMetrics(77), GetSystemMetrics(79)), 0);
    }
    // Many small steps, like a finger. A single jump would start no drag.
    public static void Glide(int x, int y) {
        var from = Now();
        for (int step = 1; step <= 10; step++)
            Put(from.x + (x - from.x) * step / 10.0, from.y + (y - from.y) * step / 10.0);
    }
    public static void Press(bool right) { Send(right ? RightDown : LeftDown, 0, 0, 0); Thread.Sleep(60); }
    public static void Release(bool right) { Send(right ? RightUp : LeftUp, 0, 0, 0); }
    // 1 is the button for back (XBUTTON1), 2 the one for forward (XBUTTON2).
    public static void Side(int button) { Send(SideDown, 0, 0, button); Thread.Sleep(60); Send(SideUp, 0, 0, button); }
    public static void Turn(int delta) { Send(Wheel, 0, 0, delta); }
}
'@
# One run of a script may change threads between commands, so it is set each time.
function Use-Pointer([scriptblock]$Do) { [Pointer]::UsePhysicalPixels(); & $Do }

$before = Use-Pointer { [Pointer]::Now() }
Use-Pointer { [Pointer]::Glide($X, $Y) }
switch ($Action) {
  'click' { [Pointer]::Press($false); [Pointer]::Release($false) }
  'right-click' { [Pointer]::Press($true); [Pointer]::Release($true) }
  'back' { [Pointer]::Side(1) }
  'forward' { [Pointer]::Side(2) }
  'drag' {
    [Pointer]::Press($false)
    try { Use-Pointer { [Pointer]::Glide($ToX, $ToY) } } finally { [Pointer]::Release($false) }
  }
  'scroll' { for ($turn = 0; $turn -lt $Steps; $turn++) { [Pointer]::Turn($Delta) } }
}
$now = Use-Pointer { [Pointer]::Now() }
@{
  from = @{ x = $before.x; y = $before.y }
  at = @{ x = $now.x; y = $now.y }
  sent = [Pointer]::Sent
  taken = [Pointer]::Taken
} | ConvertTo-Json -Compress
