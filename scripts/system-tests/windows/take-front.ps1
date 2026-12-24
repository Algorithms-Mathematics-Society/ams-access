# Another program takes the keyboard during an exam, as a click does, and says how
# long it could keep it. Prints one entry for each time, as JSON.
#
#   take-front.ps1 -ExamPid <process id> -Kind ordinary|on-top [-Times 5]
#
# The window opens over the exam without the keyboard and is then really clicked, so
# Windows makes this program the one that somebody uses and refuses a plain question
# from the exam. An ordinary window gives up its place on top the moment it has the
# keyboard; one that stays on top would hide the exam as well.
param(
  [Parameter(Mandatory)][uint32]$ExamPid,
  [Parameter(Mandatory)][ValidateSet('ordinary', 'on-top')][string]$Kind,
  [int]$Times = 5,
  [int]$WaitMs = 5000,
  # So long the exam has the keyboard in between, and a little longer each time: the app
  # records each time apart, and no slow watch in it can be met at a good moment always.
  [int]$RestMs = 2300
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class OtherWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Place { public int x, y; }
    [StructLayout(LayoutKind.Sequential)]
    struct Message { public IntPtr window; public uint id; public IntPtr wide, narrow; public uint time; public Place at; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Class {
        public uint style; public Answer answer; public int classExtra, windowExtra;
        public IntPtr module, icon, cursor, background;
        public string menu, name;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Mouse { public int x, y, data; public uint flags, time; public UIntPtr extra; }
    // The mouse is the largest member of the union in INPUT, so it gives the size.
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Mouse mouse; }
    delegate IntPtr Answer(IntPtr window, uint message, IntPtr wide, IntPtr narrow);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ushort RegisterClassW(ref Class made);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateWindowExW(uint extra, string className, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr module, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DefWindowProcW(IntPtr window, uint message, IntPtr wide, IntPtr narrow);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PeekMessageW(out Message message, IntPtr window, uint first, uint last, uint remove);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DispatchMessageW(ref Message message);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int how);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint which);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Place place);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandleW(string name);

    const uint OnTopStyle = 0x8, TaskBar = 0x40000, Framed = 0x00CF0000;
    const uint StayWhereItIs = 0x0001 | 0x0002 | 0x0010; // no size, no move, no keyboard
    const uint Activate = 0x0006, LeftDown = 0x0002, LeftUp = 0x0004;
    static readonly IntPtr Top = new IntPtr(-1), NotTop = new IntPtr(-2);

    public class Time {
        // Nothing for what never happened within the wait.
        public double? hadKeyboardAfterClickMs, examBackMs, examVisibleMs;
        public bool minimised, clicked;
    }

    static readonly Answer Proc = Handle; // Kept, or it would be collected.
    static readonly Stopwatch Clock = Stopwatch.StartNew();
    static bool staysOnTop;
    static double? activated;

    static IntPtr Handle(IntPtr window, uint message, IntPtr wide, IntPtr narrow) {
        if (message == Activate && (wide.ToInt64() & 0xFFFF) != 0) HasKeyboard(window);
        return DefWindowProcW(window, message, wide, narrow);
    }
    static bool HasKeyboard(IntPtr window) {
        if (activated != null) return true;
        activated = Clock.Elapsed.TotalMilliseconds;
        if (!staysOnTop) SetWindowPos(window, NotTop, 0, 0, 0, 0, StayWhereItIs);
        return true;
    }

    static void Work() {
        Message message;
        while (PeekMessageW(out message, IntPtr.Zero, 0, 0, 1)) DispatchMessageW(ref message);
        Thread.Sleep(2);
    }
    static bool Until(int milliseconds, Func<bool> isSo) {
        double end = Clock.Elapsed.TotalMilliseconds + milliseconds;
        do { Work(); if (isSo()) return true; } while (Clock.Elapsed.TotalMilliseconds < end);
        return false;
    }
    static uint Owner(IntPtr window) {
        uint pid = 0;
        if (window != IntPtr.Zero) GetWindowThreadProcessId(window, out pid);
        return pid;
    }
    static IntPtr Shown(Place place) { return GetAncestor(WindowFromPoint(place), 2); }
    static void Button(uint flags) {
        var input = new Input(); input.mouse.flags = flags;
        SendInput(1, new[] { input }, Marshal.SizeOf(typeof(Input)));
    }

    public static List<Time> Take(uint exam, bool onTop, int times, int waitMs, int restMs) {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        staysOnTop = onTop;
        var made = new Class { answer = Proc, module = GetModuleHandleW(null), name = "SystemTestOther", background = new IntPtr(6) };
        if (RegisterClassW(ref made) == 0) throw new Exception("RegisterClass: error " + Marshal.GetLastWin32Error());
        var place = new Place { x = 260, y = 260 };
        var all = new List<Time>();
        for (int i = 0; i < times; i++) {
            // A new one each time: nothing of the time before is left in it.
            IntPtr window = CreateWindowExW(OnTopStyle | TaskBar, made.name, "System test", Framed,
                60, 60, 400, 400, IntPtr.Zero, IntPtr.Zero, made.module, IntPtr.Zero);
            if (window == IntPtr.Zero) throw new Exception("CreateWindowEx: error " + Marshal.GetLastWin32Error());
            try { all.Add(Once(window, place, exam, waitMs, restMs + i * 150)); }
            finally { DestroyWindow(window); }
            if (all[i].examBackMs == null) break; // It never came back: nothing to take again.
        }
        return all;
    }

    static Time Once(IntPtr window, Place place, uint exam, int waitMs, int restMs) {
        var time = new Time();
        if (!Until(waitMs, () => Owner(GetForegroundWindow()) == exam)) throw new Exception("the exam is not in front at the start");
        bool over = Until(waitMs, () => {
            if (Shown(place) == window) return true;
            ShowWindow(window, 4); // without the keyboard; the first call may do nothing
            SetWindowPos(window, Top, 0, 0, 0, 0, StayWhereItIs);
            return false;
        });
        if (!over) throw new Exception("the window does not get over the exam");
        activated = null;
        SetCursorPos(place.x, place.y);
        double start = Clock.Elapsed.TotalMilliseconds;
        Button(LeftDown); Button(LeftUp);
        time.clicked = Until(waitMs, () => activated != null || (GetForegroundWindow() == window && HasKeyboard(window)));
        if (!time.clicked) return time;
        double had = activated.Value;
        time.hadKeyboardAfterClickMs = Math.Round(had - start);
        Until(waitMs, () => {
            double now = Clock.Elapsed.TotalMilliseconds;
            if (time.examBackMs == null && Owner(GetForegroundWindow()) == exam) time.examBackMs = Math.Round(now - had);
            if (time.examVisibleMs == null && Owner(Shown(place)) == exam) time.examVisibleMs = Math.Round(now - had);
            return time.examBackMs != null && time.examVisibleMs != null;
        });
        time.minimised = IsIconic(window);
        Until(restMs, () => false);
        return time;
    }
}
'@
# Not $times: that is the parameter, whatever the case of its letters.
$taken = [OtherWindow]::Take($ExamPid, $Kind -eq 'on-top', $Times, $WaitMs, $RestMs)
@{ times = @($taken | Select-Object clicked, hadKeyboardAfterClickMs, examBackMs, examVisibleMs, minimised) } |
  ConvertTo-Json -Compress -Depth 3
