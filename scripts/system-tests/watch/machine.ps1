# Writes one line of JSON every three seconds about the things that could cut this machine
# off or keep a step waiting: the network, the firewall, our processes, open windows.
param([Parameter(Mandatory)][string]$Folder)
$ErrorActionPreference = 'Continue'
$file = Join-Path $Folder 'machine.jsonl'

Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Seen {
  delegate bool Visit(IntPtr window, IntPtr data);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr data);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, char[] text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int InternalGetWindowText(IntPtr window, char[] text, int size);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  public static string[] Windows() {
    var found = new List<string>();
    EnumWindows((window, data) => {
      if (!IsWindowVisible(window)) return true;
      uint pid; GetWindowThreadProcessId(window, out pid);
      var name = new char[128]; var title = new char[128];
      int a = GetClassNameW(window, name, 128), b = InternalGetWindowText(window, title, 128);
      found.Add(pid + " " + new string(name, 0, a) + " | " + new string(title, 0, b));
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
}
'@

# "ok" with the time it took, or why not. The addresses are the ones this job needs anyway.
function Test-Way([string]$HostName) {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $client = [Net.Sockets.TcpClient]::new()
  try {
    if ($client.ConnectAsync($HostName, 443).Wait(4000)) { return "ok $($watch.ElapsedMilliseconds) ms" }
    return 'no answer in 4000 ms'
  } catch { return "$($_.Exception.InnerException.InnerException.Message ?? $_.Exception.Message)" }
  finally { $client.Dispose() }
}

$ours = 'ams-access', 'msiexec', 'uninstall', 'Un_A', 'Un', 'Au_', 'msedgewebview2', 'MicrosoftEdgeUpdate', 'taskkill', 'node', 'Runner.Worker', 'Runner.Listener', 'hosted-compute-agent', 'ShutdownHost', 'WerFault'
$results = ([Uri]$env:ACTIONS_RESULTS_URL).Host
while ($true) {
  $began = Get-Date
  $firewall = New-Object -ComObject HNetCfg.FwPolicy2
  $rules = @($firewall.Rules)
  $restart = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired' | Where-Object { Test-Path $_ }
  $memory = Get-CimInstance Win32_OperatingSystem
  [ordered]@{
    at        = $began.ToUniversalTime().ToString('o')
    github    = Test-Way 'github.com'
    results   = Test-Way $results
    adapters  = @([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.NetworkInterfaceType -ne 'Loopback' } | ForEach-Object { "$($_.Name): $($_.OperationalStatus)" })
    # 1 domain, 2 private, 4 public. Outbound: 0 is block, 1 is allow.
    profiles  = @(1, 2, 4 | ForEach-Object { "$_ on=$($firewall.FirewallEnabled($_)) out=$($firewall.DefaultOutboundAction($_))" })
    rules     = $rules.Count
    blocksOut = @($rules | Where-Object { $_.Enabled -and $_.Direction -eq 2 -and $_.Action -eq 0 }).Count
    ourRules  = @($rules | Where-Object { $_.Name -like 'AMS*' } | ForEach-Object { $_.Name })
    proxy     = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings').ProxyEnable
    processes = @(Get-Process | Where-Object { $_.ProcessName -in $ours -or $_.ProcessName -like '*setup*' } | ForEach-Object { "$($_.Id) $($_.ProcessName) $([int]$_.TotalProcessorTime.TotalSeconds)s" })
    windows   = [Seen]::Windows()
    leaving   = [Seen]::GetSystemMetrics(0x2000) -ne 0
    restart   = @($restart)
    freeMb    = [int]($memory.FreePhysicalMemory / 1024)
    tookMs    = [int]((Get-Date) - $began).TotalMilliseconds
  } | ConvertTo-Json -Depth 3 -Compress | Add-Content -LiteralPath $file -Encoding utf8
  Start-Sleep -Seconds 3
}
