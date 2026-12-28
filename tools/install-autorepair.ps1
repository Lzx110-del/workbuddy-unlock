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
$wrapper = Join-Path $PSScriptRoot 'autorepair.cmd'
$q = [char]34
$lines = @('@echo off', ($q + $NodePath + $q + ' ' + $q + $cli + $q + ' apply --canary --quiet'))
Set-Content -LiteralPath $wrapper -Value $lines -Encoding ASCII
$tr = $q + $wrapper + $q
& schtasks.exe /Create /TN $TaskName /SC MINUTE /MO $Minutes /TR $tr /F
if ($LASTEXITCODE -ne 0) { throw ('schtasks failed: ' + $LASTEXITCODE) }
Write-Host ('Installed scheduled task ' + $TaskName + ' every ' + $Minutes + ' min -> ' + $wrapper)
