param(
  [string]$TaskName = 'WorkBuddyUnlockAutoRepair',
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$valueName = 'WorkBuddyUnlockWatcher'
$legacyTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
$marker = 'workbuddy-unlock.*(watch-changes\.js|run-hidden\.vbs)'

if ($Remove) {
  Remove-ItemProperty -Path $runKey -Name $valueName -ErrorAction SilentlyContinue
  if ($legacyTask) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $marker } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Write-Host 'Removed the hidden WorkBuddy prompt watcher (HKCU Run + legacy scheduled task).'
  exit 0
}

$vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
$watcher = Join-Path $PSScriptRoot 'watch-changes.js'
foreach ($f in @($vbs, $watcher)) {
  if (-not (Test-Path -LiteralPath $f)) { throw ('missing ' + $f) }
}

# The old every-minute scheduled task ran node.exe directly and flashed a console window.
if ($legacyTask) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }

# Restart any previously installed watcher so it picks up the current script.
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $marker } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$wscript = Join-Path $env:WINDIR 'System32\wscript.exe'
$command = '"' + $wscript + '" //B "' + $vbs + '"'
Set-ItemProperty -Path $runKey -Name $valueName -Value $command
Start-Process -FilePath $wscript -ArgumentList @('//B', ('"' + $vbs + '"')) -WindowStyle Hidden

Write-Host 'Installed the hidden WorkBuddy prompt watcher.'
Write-Host ('  Run key: HKCU\Software\Microsoft\Windows\CurrentVersion\Run\' + $valueName)
Write-Host ('  Watcher: ' + $watcher + ' (patches only when .tpl files change)')
Write-Host '  At logon wscript starts the Node watcher with a hidden window; no scheduled task is used.'
