# supervise.ps1 — keeps one beyin-bridge running while wmux is running.
# Meant for a Windows logon scheduled task (see README). Checks every 30 s:
# wmux up and no bridge -> start one. The bridge itself retries while wmux
# restarts; it only exits when its first connection fails.

$ErrorActionPreference = 'Stop'
$mutex = New-Object System.Threading.Mutex($false, 'Local\wmux-beyin-bridge-supervisor')
if (-not $mutex.WaitOne(0)) { exit 0 }  # another supervisor is already running

$bridge = Join-Path $PSScriptRoot 'beyin-bridge.mjs'
$log = Join-Path $env:USERPROFILE '.wmux\beyin-bridge.log'
$node = (Get-Command node -ErrorAction Stop).Source

function Test-Wmux { [bool](Get-Process wmux -ErrorAction SilentlyContinue | Where-Object { $_.Path -like '*\app-*\wmux.exe' }) }
function Test-Bridge {
  [bool](Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -like '*beyin-bridge.mjs*' -and $_.CommandLine -notlike '*--dry*' })
}

while ($true) {
  try {
    if ((Test-Wmux) -and -not (Test-Bridge)) {
      Start-Sleep -Seconds 10  # let wmux finish booting its pipe
      Add-Content -Path $log -Value "[supervise $(Get-Date -Format o)] starting bridge" -Encoding utf8
      Start-Process -FilePath 'cmd.exe' -WindowStyle Hidden `
        -ArgumentList "/c `"`"$node`" `"$bridge`" >> `"$log`" 2>&1`""
    }
  } catch {
    Add-Content -Path $log -Value "[supervise $(Get-Date -Format o)] error: $($_.Exception.Message)" -Encoding utf8
  }
  Start-Sleep -Seconds 30
}
