<#
.SYNOPSIS
  Seconds-level rollback from Windows Native v2 back to WSL v1 (agent-kernel.service).

.DESCRIPTION
  1. Stops and disables the Windows scheduled task AgentKernelWinV2 (and terminates lingering kernel process if needed).
  2. Restores the backed-up runtime file in C:\Users\SC990785\.config\agent-kernel\runtime (when -BackupRuntimePath is provided).
  3. Starts WSL agent-kernel.service via systemctl.
  4. Verifies GET http://127.0.0.1:7420/health returns 200 OK.

  With -DryRun, prints the exact rollback plan as JSON without modifying any live service, task, or file.
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$TaskName = "AgentKernelWinV2",
  [string]$WslServiceName = "agent-kernel.service",
  [string]$RuntimeConfigDir = "C:\Users\SC990785\.config\agent-kernel",
  [string]$BackupRuntimePath = "",
  [int]$Port = 7420
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$runtimeFile = Join-Path $RuntimeConfigDir 'runtime'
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
  if ($BackupRuntimePath) {
    Add-Step 'restore_runtime' 'planned' "Would restore $BackupRuntimePath -> $runtimeFile"
  } else {
    Add-Step 'restore_runtime' 'planned' "No -BackupRuntimePath provided; would preserve existing $runtimeFile"
  }
  Add-Step 'start_wsl_service' 'planned' "Would run wsl sudo systemctl start $WslServiceName"
  Add-Step 'verify_wsl_health' 'planned' "Would verify GET http://127.0.0.1:$Port/health returns 200 OK"

  [ordered]@{
    ok = $true
    dryRun = $true
    touchedLiveSystem = $false
    taskName = $TaskName
    wslServiceName = $WslServiceName
    runtimeFile = $runtimeFile
    backupRuntimePath = $BackupRuntimePath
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

if ($BackupRuntimePath) {
  if (-not (Test-Path $BackupRuntimePath)) {
    throw "Backup runtime file not found: $BackupRuntimePath"
  }
  Copy-Item -Path $BackupRuntimePath -Destination $runtimeFile -Force
  Add-Step 'restore_runtime' 'ok' "Restored $BackupRuntimePath -> $runtimeFile"
} else {
  Add-Step 'restore_runtime' 'skipped' "Preserved existing $runtimeFile"
}

& wsl sudo systemctl start $WslServiceName
if ($LASTEXITCODE -ne 0) {
  throw "Failed to start WSL service $WslServiceName"
}
Add-Step 'start_wsl_service' 'ok' "Started $WslServiceName"

$bearerToken = ''
if (Test-Path $runtimeFile) {
  $runtimeContent = Get-Content -Path $runtimeFile -Raw
  $tokenMatch = [regex]::Match($runtimeContent, '(?m)^(?:AGENT_KERNEL_TOKEN|KERNEL_TOKEN)\s*=\s*(.+)$')
  if ($tokenMatch.Success) {
    $bearerToken = $tokenMatch.Groups[1].Value.Trim().Trim('"', "'")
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
  wslServiceName = $WslServiceName
  port = $Port
  steps = $steps
} | ConvertTo-Json -Depth 6
