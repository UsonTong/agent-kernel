<#
.SYNOPSIS
  Seconds-level rollback from Windows Native v2 back to WSL v1 (agent-kernel.service).

.DESCRIPTION
  1. Stops and disables the Windows scheduled task AgentKernelWinV2.
  2. Finds and terminates any lingering Windows node.exe kernel process (agent-kernel\runtime\dist\src\cli.js or dist\src\cli.js serve)
     so port 7420 is released immediately.
  3. Restores the backed-up runtime directory (runtime.bak-<ts>) into C:\Users\SC990785\.config\agent-kernel\runtime
     when -BackupRuntimeDir (or alias -BackupRuntimePath) is provided.
  4. Starts WSL agent-kernel.service via wsl.exe -d $WslDistro -u root -- systemctl start.
  5. Reads bearer token from C:\Users\SC990785\.config\agent-kernel\client.json and verifies GET http://127.0.0.1:7420/health returns 200 OK.

  With -DryRun, prints the exact rollback plan as JSON without modifying any live service, task, process, or directory.
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$TaskName = "AgentKernelWinV2",
  [string]$WslDistro = "Ubuntu-24.04",
  [string]$WslServiceName = "agent-kernel.service",
  [string]$RuntimeConfigDir = "C:\Users\SC990785\.config\agent-kernel",
  [Alias('BackupRuntimePath')]
  [string]$BackupRuntimeDir = "",
  [int]$Port = 7420
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$runtimeDir = Join-Path $RuntimeConfigDir 'runtime'
$clientJsonPath = Join-Path $RuntimeConfigDir 'client.json'
$steps = New-Object System.Collections.Generic.List[object]

function Add-Step([string]$Name, [string]$Status, [string]$Detail) {
  $steps.Add([ordered]@{
    step = $Name
    status = $Status
    detail = $Detail
  })
}

if ($DryRun) {
  Add-Step 'stop_windows_task' 'planned' "Would stop and disable scheduled task $TaskName"
  Add-Step 'stop_windows_node_processes' 'planned' "Would query Win32_Process for node.exe running agent-kernel\runtime\dist\src\cli.js (or dist\src\cli.js serve) and terminate to release port $Port"
  if ($BackupRuntimeDir) {
    Add-Step 'restore_runtime_dir' 'planned' "Would restore runtime directory $BackupRuntimeDir -> $runtimeDir"
  } else {
    Add-Step 'restore_runtime_dir' 'planned' "No -BackupRuntimeDir provided; would preserve existing runtime directory $runtimeDir"
  }
  Add-Step 'start_wsl_service' 'planned' "Would run wsl.exe -d $WslDistro -u root -- systemctl start $WslServiceName"
  Add-Step 'verify_wsl_health' 'planned' "Would read token from $clientJsonPath and verify GET http://127.0.0.1:$Port/health returns 200 OK"

  [ordered]@{
    ok = $true
    dryRun = $true
    touchedLiveSystem = $false
    taskName = $TaskName
    wslDistro = $WslDistro
    wslServiceName = $WslServiceName
    clientJsonPath = $clientJsonPath
    runtimeDir = $runtimeDir
    backupRuntimeDir = $BackupRuntimeDir
    port = $Port
    steps = $steps
  } | ConvertTo-Json -Depth 6
  exit 0
}

# === LIVE ROLLBACK PATH ===
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Disable-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | Out-Null
  Add-Step 'stop_windows_task' 'ok' "Stopped and disabled $TaskName"
} else {
  Add-Step 'stop_windows_task' 'skipped' "Scheduled task $TaskName not found"
}

$killedPids = New-Object System.Collections.Generic.List[int]
$nodeProcs = Get-CimInstance -ClassName Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
foreach ($proc in @($nodeProcs)) {
  if ($null -eq $proc -or $null -eq $proc.CommandLine) { continue }
  $cmdLine = [string]$proc.CommandLine
  $matchesRuntime = $cmdLine -match 'agent-kernel[\\/]runtime[\\/]dist[\\/]src[\\/]cli\.js'
  $matchesServe = ($cmdLine -match 'dist[\\/]src[\\/]cli\.js') -and ($cmdLine -match '(^|\s)serve(\s|$)')
  if ($matchesRuntime -or $matchesServe) {
    $pidInt = [int]$proc.ProcessId
    Stop-Process -Id $pidInt -Force -ErrorAction SilentlyContinue
    $killedPids.Add($pidInt)
  }
}
if ($killedPids.Count -gt 0) {
  Start-Sleep -Milliseconds 500
  Add-Step 'stop_windows_node_processes' 'ok' ("Terminated Windows kernel node.exe PID(s) to release port ${Port}: " + ($killedPids -join ','))
} else {
  Add-Step 'stop_windows_node_processes' 'skipped' "No matching Windows kernel node.exe processes running"
}

$rolledBackSnapshotDir = ''
if ($BackupRuntimeDir) {
  if (-not (Test-Path $BackupRuntimeDir -PathType Container)) {
    throw "Backup runtime directory not found (or not a directory): $BackupRuntimeDir"
  }
  if (Test-Path $runtimeDir) {
    if (-not (Test-Path $runtimeDir -PathType Container)) {
      throw "Expected runtime directory at $runtimeDir, but found a file instead"
    }
    $rolledBackSnapshotDir = Join-Path $RuntimeConfigDir ("runtime.v2-before-rollback-" + $timestamp)
    Move-Item -Path $runtimeDir -Destination $rolledBackSnapshotDir -Force
  }
  Copy-Item -Path $BackupRuntimeDir -Destination $runtimeDir -Recurse -Force
  Add-Step 'restore_runtime_dir' 'ok' "Restored runtime directory $BackupRuntimeDir -> $runtimeDir (previous runtime saved at $rolledBackSnapshotDir)"
} else {
  Add-Step 'restore_runtime_dir' 'skipped' "Preserved existing runtime directory $runtimeDir"
}

& wsl.exe -d $WslDistro -u root -- systemctl start $WslServiceName
if ($LASTEXITCODE -ne 0) {
  throw "Failed to start WSL service $WslServiceName in $WslDistro"
}
Add-Step 'start_wsl_service' 'ok' "Started $WslServiceName in $WslDistro"

$bearerToken = ''
if (Test-Path $clientJsonPath -PathType Leaf) {
  $clientCfg = Get-Content -Path $clientJsonPath -Raw | ConvertFrom-Json
  if ($clientCfg -and $clientCfg.PSObject.Properties['token']) {
    $bearerToken = ([string]$clientCfg.token).Trim()
  }
}

$ready = $false
for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $headers = if ($bearerToken) { @{ Authorization = "Bearer $bearerToken" } } else { @{} }
    $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Headers $headers -Method GET -TimeoutSec 3
    if ($resp.status -eq 'ok') {
      $ready = $true
      break
    }
  } catch { }
}
if (-not $ready) {
  throw "WSL $WslServiceName did not respond healthy on 127.0.0.1:$Port within 10s"
}
Add-Step 'verify_wsl_health' 'ok' "WSL kernel healthy on 127.0.0.1:$Port"

[ordered]@{
  ok = $true
  dryRun = $false
  taskName = $TaskName
  wslDistro = $WslDistro
  wslServiceName = $WslServiceName
  clientJsonPath = $clientJsonPath
  runtimeDir = $runtimeDir
  backupRuntimeDir = $BackupRuntimeDir
  rolledBackSnapshotDir = $rolledBackSnapshotDir
  killedWindowsNodePids = $killedPids
  port = $Port
  steps = $steps
} | ConvertTo-Json -Depth 6
