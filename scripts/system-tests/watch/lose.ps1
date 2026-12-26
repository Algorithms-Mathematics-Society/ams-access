# Loses this throwaway machine for GitHub in a known way, so that its page about the job
# can be compared with that of a machine that was lost for an unknown reason.
param([Parameter(Mandatory)][ValidateSet('no-network', 'runner-stands-still', 'switched-off', 'step-kept-open')][string]$Way)
$ErrorActionPreference = 'Stop'
Write-Output "$((Get-Date).ToUniversalTime().ToString('o')) $Way"
Start-Sleep -Seconds 20
switch ($Way) {
  'no-network' { Get-NetAdapter | Disable-NetAdapter -Confirm:$false }
  'switched-off' { Stop-Computer -Force }
  'runner-stands-still' {
    Add-Type -Namespace Lab -Name Native -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process);'
    Get-Process Runner.Worker, Runner.Listener | ForEach-Object { [Lab.Native]::NtSuspendProcess($_.Handle) }
  }
  'step-kept-open' {
    # Its parent ends at once, so it is nobody's child, and it holds the output of the step.
    node -e "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3e6)'], { detached: true, stdio: 'inherit' }).unref()"
  }
}
Start-Sleep -Seconds 1500
