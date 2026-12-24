# Runs one ignored test of a Rust test program as a new user of this computer who is no
# administrator, and removes that user again. The exit code is the one of the test.
#
#   as-normal-user.ps1 -Program <file> -Test <name>
#
# The account that a hosted machine uses has administrator rights all the time, and
# nothing it does shows what an ordinary candidate may do. Only for a throwaway machine.
param(
  [Parameter(Mandatory)][string]$Program,
  [Parameter(Mandatory)][string]$Test
)
$ErrorActionPreference = 'Stop'

$id = [guid]::NewGuid().ToString('N')
$name = "ams-test-$($id.Substring(0, 8))"
# Not longer than 14 characters: "net user" asks a question about a longer one.
$password = "Aa1!$($id.Substring(8, 10))"
$folder = Join-Path $env:PUBLIC $name
$users = '*S-1-5-32-545'
$exitCode = 1

net user $name $password /add | Out-Null
if ($LASTEXITCODE -ne 0) { throw "the user could not be made: $LASTEXITCODE" }
$sid = [Security.Principal.NTAccount]::new($name).Translate([Security.Principal.SecurityIdentifier]).Value
try {
  New-Item -ItemType Directory $folder | Out-Null
  icacls $folder /grant "${users}:(OI)(CI)RX" | Out-Null
  $copy = Copy-Item -LiteralPath $Program -Destination $folder -PassThru

  # Not Start-Process: that one hands over the folders of the account it runs in.
  $start = [Diagnostics.ProcessStartInfo]::new($copy.FullName, "--ignored --nocapture $Test")
  $start.UserName = $name
  $start.Domain = $env:COMPUTERNAME
  $start.PasswordInClearText = $password
  $start.LoadUserProfile = $true
  $start.WorkingDirectory = $folder
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $process = [Diagnostics.Process]::Start($start)
  $output = $process.StandardOutput.ReadToEndAsync()
  $errors = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit(120000)) {
    $process.Kill($true)
    Write-Output 'no end within two minutes'
  } else {
    $exitCode = $process.ExitCode
  }
  Write-Output $output.Result $errors.Result
} finally {
  # What stays behind does not change the result.
  $ErrorActionPreference = 'Continue'
  Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" | Remove-CimInstance
  net user $name /delete | Out-Null
  Remove-Item -Recurse -Force $folder
}
exit $exitCode
