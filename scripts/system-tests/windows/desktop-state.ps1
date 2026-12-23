# What a lockdown may change on this desktop, as JSON.
#
#   desktop-state.ps1 [-AppPid <process id>[,<process id>...]]
param([string]$AppPid = '0')
$ErrorActionPreference = 'Stop'

Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class Desktop {
  [StructLayout(LayoutKind.Sequential)]
  public struct Rect { public int Left, Top, Right, Bottom; }
  public delegate bool Visit(IntPtr window, IntPtr data);

  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out Rect rect);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, char[] text, int size);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr window, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowW(string className, string title);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

  public class Window {
    public string className; public bool visible, topmost; public int width, height, x, y;
  }

  public static Window Describe(IntPtr window) {
    if (window == IntPtr.Zero) return null;
    Rect rect; GetWindowRect(window, out rect);
    var name = new char[128];
    int length = GetClassNameW(window, name, name.Length);
    return new Window {
      className = new string(name, 0, length),
      visible = IsWindowVisible(window),
      topmost = (GetWindowLongPtr(window, -20).ToInt64() & 8) != 0,
      x = rect.Left, y = rect.Top, width = rect.Right - rect.Left, height = rect.Bottom - rect.Top,
    };
  }

  public static List<Window> VisibleWindowsOf(uint owner) {
    var found = new List<Window>();
    EnumWindows((window, data) => {
      uint pid; GetWindowThreadProcessId(window, out pid);
      if (pid == owner && IsWindowVisible(window)) found.Add(Describe(window));
      return true;
    }, IntPtr.Zero);
    return found;
  }

  public static Window Taskbar() { return Describe(FindWindowW("Shell_TrayWnd", null)); }
  public static int[] Screen() { return new[] { GetSystemMetrics(0), GetSystemMetrics(1) }; }
}
'@

# The settings a lockdown writes: packages/platform-rs/src/windows/registry_recovery.rs.
$settings = [ordered]@{}
foreach ($setting in @(
    @('Software\Microsoft\Windows\CurrentVersion\Policies\System', 'DisableTaskMgr'),
    @('Software\Microsoft\Windows\CurrentVersion\GameDVR', 'AppCaptureEnabled'),
    @('System\GameConfigStore', 'GameDVR_Enabled'),
    @('Software\Microsoft\GameBar', 'UseNexusForGameBarEnabled'),
    @('Software\Microsoft\Windows\CurrentVersion\PrecisionTouchPad', 'ThreeFingerSlideEnabled'),
    @('Software\Microsoft\Windows\CurrentVersion\PrecisionTouchPad', 'FourFingerSlideEnabled')
  )) {
  $key = Get-Item -LiteralPath "HKCU:\$($setting[0])" -ErrorAction SilentlyContinue
  $settings[$setting[1]] = if ($key) { $key.GetValue($setting[1], $null) } else { $null }
}

$screen = [Desktop]::Screen()
[ordered]@{
  session  = (Get-Process -Id $PID).SessionId
  screen   = @{ width = $screen[0]; height = $screen[1] }
  taskbar  = [Desktop]::Taskbar()
  windows  = @($AppPid -split ',' | ForEach-Object { [Desktop]::VisibleWindowsOf([uint32]$_) })
  settings = $settings
} | ConvertTo-Json -Depth 4 -Compress
