param(
  [int]$Minutes = 5,
  [string]$TaskName = 'WorkBuddyUnlockAutoRepair',
  [string]$NodePath = 'C:\Program Files\nodejs\node.exe',
  [switch]$Remove
)
$ErrorActionPreference = 'Stop'
if ($Remove) {
  & schtasks.exe /Delete /TN $TaskName /F
  exit $LASTEXITCODE
}
if (-not (Test-Path -LiteralPath $NodePath)) {
  $c = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($c) { $NodePath = $c.Source }
}
if (-not (Test-Path -LiteralPath $NodePath)) { throw 'node.exe not found; pass -NodePath' }
$root = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $root 'bin\workbuddy-unlock.js'
$action = New-ScheduledTaskAction -Execute $NodePath -Argument ('"' + $cli + '" apply --canary --quiet')
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $Minutes)
$settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Write-Host ('Installed scheduled task ' + $TaskName + ' every ' + $Minutes + ' min -> node.exe ' + $cli + ' apply --canary --quiet (hidden, no cmd wrapper)')
