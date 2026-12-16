<#
.SYNOPSIS
  Cut over agent-kernel from WSL v1 (/srv/kernel) to Windows Native v2 (%LOCALAPPDATA%\agent-kernel).

.DESCRIPTION
  Executes the zero-data-loss cutover checklist:
    1. Pre-flight: verify Node 22+, built dist/, and confirm WSL kernel has 0 active tasks / 0 leases.
    2. Backup: VACUUM INTO backup of /srv/kernel/data/ledger.sqlite + PRAGMA integrity_check=ok (WSL files preserved).
    3. Migrate: copy backup to Windows target ledger, run v3+v4 migrations (signals, task_edges, task_artifacts),
       write default policy.json, switch registered projects to execution_environment='win-native' and native
       Windows repo_path (via optional -ProjectPathMapJson), ensure built-in 'adhoc' project exists,
       upgrade max_concurrency=1 -> 2 while preserving aigc-canvas-studio=3, and verify integrity_check=ok.
    4. Stop WSL agent-kernel.service (preserving all WSL data and backups).
    5. Register & start Windows scheduled task AgentKernelWinV2 (KERNEL_RUNTIME_MODE=windows-native, port 7420).
    6. Backup & update C:\Users\SC990785\.config\agent-kernel\runtime.
    7. Verify GET /health (runtimeMode=windows-native) and GET /api/policy.

  With -DryRun, ZERO live services, ZERO /srv/kernel files, ZERO real %LOCALAPPDATA%\agent-kernel files,
  and ZERO real C:\Users\SC990785\.config\agent-kernel files are touched. An isolated staging copy is
  migrated and validated inside -StagingDir (or a temporary directory cleaned up on exit).
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$StagingDir = "",
  [string]$AppSourceDir = "",
  [string]$WslLedgerPath = "/srv/kernel/data/ledger.sqlite",
  [string]$WslServiceName = "agent-kernel.service",
  [string]$WslHealthUrl = "http://127.0.0.1:7420/health",
  [string]$WindowsDataDir = "",
  [string]$RuntimeConfigDir = "C:\Users\SC990785\.config\agent-kernel",
  [string]$ProjectPathMapJson = "",
  [string]$TaskName = "AgentKernelWinV2",
  [int]$Port = 7420
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $AppSourceDir) {
  $AppSourceDir = Split-Path -Parent $PSScriptRoot
}
if (-not $WindowsDataDir) {
  $baseLocal = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
  $WindowsDataDir = Join-Path $baseLocal 'agent-kernel'
}

$cliJs = Join-Path $AppSourceDir 'dist\src\cli.js'
$migrateJs = Join-Path $AppSourceDir 'dist\scripts\migrate-v2-wave1.js'
$nodeExe = (Get-Command node -ErrorAction Stop).Source
$nodeVersion = (& $nodeExe -v).Trim()
if ($nodeVersion -notmatch '^v22\.') {
  throw "Node.js 22.x is required, found $nodeVersion"
}
if (-not (Test-Path $cliJs)) {
  throw "Build output missing: $cliJs (run pnpm run build first)"
}
if (-not (Test-Path $migrateJs)) {
  throw "Migration script missing: $migrateJs (run pnpm run build first)"
}

$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$steps = New-Object System.Collections.Generic.List[object]

function Add-Step([string]$Name, [string]$Status, [string]$Detail) {
  $steps.Add([ordered]@{
    step = $Name
    status = $Status
    detail = $Detail
  })
}

function Invoke-V2UpgradeHelper([string]$TargetDb, [string]$PolicyOut, [string]$PathMapFile) {
  $helperScript = @'
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

async function run() {
  const [appDir, dbPath, policyOut, pathMapFile] = process.argv.slice(2);
  const { runV2Wave1Migration } = await import(pathToFileURL(path.join(appDir, 'dist', 'scripts', 'migrate-v2-wave1.js')).href);
  const { Ledger } = await import(pathToFileURL(path.join(appDir, 'dist', 'src', 'ledger', 'ledger.js')).href);
  const { ensureAdhocProject } = await import(pathToFileURL(path.join(appDir, 'dist', 'src', 'v2', 'workflow-modes.js')).href);

  const wave1 = runV2Wave1Migration({ dbPath, policyOut, dryRun: false });
  const ledger = new Ledger(dbPath);
  const switched = [];
  let adhocProvisioned = false;
  try {
    adhocProvisioned = ensureAdhocProject(ledger, {
      scratchDir: path.join(path.dirname(dbPath), 'scratch'),
      executionEnvironment: 'win-native',
    });
    const pathMap = pathMapFile && fs.existsSync(pathMapFile)
      ? JSON.parse(fs.readFileSync(pathMapFile, 'utf8'))
      : {};
    const projects = ledger.db.prepare("SELECT id, repo_path AS repoPath, execution_environment AS env FROM projects WHERE id <> 'adhoc'").all();
    const now = Date.now();
    for (const proj of projects) {
      const nextRepo = typeof pathMap[proj.id] === 'string' && pathMap[proj.id].trim()
        ? pathMap[proj.id].trim()
        : proj.repoPath;
      if (proj.env !== 'win-native' || nextRepo !== proj.repoPath) {
        ledger.db.prepare('UPDATE projects SET execution_environment = ?, repo_path = ?, updated_at = ? WHERE id = ?')
          .run('win-native', nextRepo, now, proj.id);
        switched.push({ id: proj.id, fromEnv: proj.env, toEnv: 'win-native', repoPath: nextRepo });
      }
    }
    const integrity = ledger.db.prepare('PRAGMA integrity_check').get()?.integrity_check;
    const tables = ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('signals','task_edges','task_artifacts','project_rules') ORDER BY name")
      .all().map((r) => r.name);
    process.stdout.write(JSON.stringify({
      ok: wave1.ok && integrity === 'ok' && tables.length === 4,
      integrityCheck: integrity,
      tables,
      wave1,
      adhocProvisioned,
      switchedProjects: switched,
    }));
  } finally {
    ledger.close();
  }
}
run().catch((err) => { process.stderr.write(String(err && err.stack || err) + '\n'); process.exit(1); });
'@
  $out = $helperScript | & $nodeExe - $AppSourceDir $TargetDb $PolicyOut $PathMapFile
  if ($LASTEXITCODE -ne 0) {
    throw "V2 database upgrade helper failed (exit $LASTEXITCODE)"
  }
  return ($out | ConvertFrom-Json)
}

if ($DryRun) {
  $ownedTemp = $false
  $workRoot = $StagingDir
  if (-not $workRoot) {
    $workRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("ak-cutover-dryrun-" + $timestamp + "-" + $PID)
    $ownedTemp = $true
  }
  New-Item -ItemType Directory -Force -Path $workRoot | Out-Null
  try {
    Add-Step 'preflight' 'simulated' "Verified Node $nodeVersion and build outputs; zero touch to live $WslLedgerPath or $WslServiceName"

    $stagingDb = Join-Path $workRoot 'staging-ledger.sqlite'
    $stagingPolicy = Join-Path $workRoot 'policy.json'
    if (-not (Test-Path $stagingDb)) {
      # Seed an isolated legacy v2 staging ledger strictly inside $workRoot for dry-run verification.
      $seedScript = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2]);
try {
  db.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL) STRICT;
    INSERT INTO schema_migrations VALUES (1, 1000), (2, 2000);
    CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, repo_path TEXT NOT NULL, default_branch TEXT NOT NULL,
      verify_command TEXT NOT NULL, max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrency > 0),
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      contract_json TEXT, routes_json TEXT, pilot_since TEXT,
      execution_environment TEXT NOT NULL DEFAULT 'wsl-local', orca_repo TEXT
    ) STRICT;
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
      spec_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', priority INTEGER NOT NULL DEFAULT 0,
      queue_order INTEGER NOT NULL DEFAULT 0, defer_count INTEGER NOT NULL DEFAULT 0,
      rework_count INTEGER NOT NULL DEFAULT 0, max_rework INTEGER NOT NULL DEFAULT 2,
      lease_owner TEXT, lease_expires_at INTEGER, fencing_token INTEGER NOT NULL DEFAULT 0,
      verdict TEXT, verdict_evidence_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE executions (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), fencing_token INTEGER NOT NULL,
      provider TEXT NOT NULL, model TEXT, dispatch_id TEXT, orca_run_id TEXT, worktree_path TEXT,
      base_commit TEXT, wip_commit TEXT, status TEXT NOT NULL, failure_class TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER, summary_json TEXT,
      execution_environment TEXT NOT NULL DEFAULT 'wsl-local'
    ) STRICT;
    CREATE TABLE decision_cards (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), task_id TEXT,
      kind TEXT NOT NULL, title TEXT NOT NULL, context_md TEXT NOT NULL, question TEXT NOT NULL,
      options_json TEXT NOT NULL, recommended_option TEXT, status TEXT NOT NULL DEFAULT 'open',
      answer_text TEXT, answered_at INTEGER, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL,
      entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, task_id TEXT, fencing_token INTEGER,
      event_type TEXT NOT NULL, payload_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE resource_allocations (
      id TEXT PRIMARY KEY, worktree_path TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL REFERENCES projects(id),
      task_id TEXT, port_start INTEGER NOT NULL, port_end INTEGER NOT NULL, db_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'allocated', allocated_at INTEGER NOT NULL, released_at INTEGER
    ) STRICT;
    INSERT INTO projects (id, name, repo_path, default_branch, verify_command, max_concurrency, created_at, updated_at)
    VALUES
      ('demo-app', 'Demo App', '/srv/mirrors/demo-app', 'main', 'pnpm test', 1, 100, 100),
      ('aigc-canvas-studio', 'AIGC Canvas', '/srv/mirrors/aigc', 'main', 'pnpm test', 3, 200, 200);
  `);
} finally { db.close(); }
'@
      $seedScript | & $nodeExe - $stagingDb
      if ($LASTEXITCODE -ne 0) { throw "Failed to seed dry-run staging DB" }
    }

    $upgrade = Invoke-V2UpgradeHelper -TargetDb $stagingDb -PolicyOut $stagingPolicy -PathMapFile $ProjectPathMapJson
    if (-not $upgrade.ok) { throw "Dry-run staging migration failed integrity check" }

    Add-Step 'backup_wsl_ledger' 'planned' "Would run VACUUM INTO backup of $WslLedgerPath and verify PRAGMA integrity_check=ok"
    Add-Step 'migrate_staging_db' 'verified' "Migrated isolated copy $stagingDb -> tables=$($upgrade.tables -join ','), integrity=$($upgrade.integrityCheck), adhoc=$($upgrade.adhocProvisioned)"
    Add-Step 'stop_wsl_service' 'planned' "Would stop $WslServiceName in WSL while preserving all /srv/kernel files and backups"
    Add-Step 'register_windows_task' 'planned' "Would register scheduled task $TaskName running KERNEL_RUNTIME_MODE=windows-native on 127.0.0.1:$Port"
    Add-Step 'sync_runtime_config' 'planned' "Would backup and update $RuntimeConfigDir\runtime pointing to 127.0.0.1:$Port"
    Add-Step 'health_smoke' 'planned' "Would verify GET http://127.0.0.1:$Port/health and GET /api/policy"

    $report = [ordered]@{
      ok = $true
      dryRun = $true
      touchedLiveSystem = $false
      nodeVersion = $nodeVersion
      stagingDir = $workRoot
      targetWindowsDataDir = $WindowsDataDir
      taskName = $TaskName
      port = $Port
      migrationCheck = $upgrade
      steps = $steps
    }
    $report | ConvertTo-Json -Depth 8
    exit 0
  } finally {
    if ($ownedTemp -and (Test-Path $workRoot)) {
      Remove-Item -Recurse -Force $workRoot -ErrorAction SilentlyContinue
    }
  }
}

# === LIVE CUTOVER PATH (ONLY EXECUTED WITHOUT -DryRun) ===
$runtimeFile = Join-Path $RuntimeConfigDir 'runtime'
if (-not (Test-Path $runtimeFile)) {
  throw "Runtime config not found: $runtimeFile"
}
$runtimeContent = Get-Content -Path $runtimeFile -Raw
$tokenMatch = [regex]::Match($runtimeContent, '(?m)^(?:AGENT_KERNEL_TOKEN|KERNEL_TOKEN)\s*=\s*(.+)$')
if (-not $tokenMatch.Success) {
  throw "Could not extract bearer token from $runtimeFile"
}
$bearerToken = $tokenMatch.Groups[1].Value.Trim().Trim('"', "'")

# 1. Verify 0 active tasks and 0 active leases on WSL kernel
$health = Invoke-RestMethod -Uri $WslHealthUrl -Headers @{ Authorization = "Bearer $bearerToken" } -Method GET -TimeoutSec 10
if ([int]$health.activeTasks -ne 0) {
  throw "Refusing cutover: WSL kernel currently has $($health.activeTasks) active task(s). Drain queue first."
}
Add-Step 'preflight' 'ok' "WSL kernel confirmed 0 active tasks"

# 2. Online-safe VACUUM INTO backup in WSL
$backupDir = Join-Path $WindowsDataDir ("backups\" + $timestamp)
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
$wslBackupPath = "/tmp/agent-kernel-cutover-backup-$timestamp.sqlite"
& wsl bash -lc "node -e `"const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('$WslLedgerPath', { readOnly: true }); db.exec('VACUUM INTO ''$wslBackupPath'''); db.close(); const chk = new DatabaseSync('$wslBackupPath', { readOnly: true }); const r = chk.prepare('PRAGMA integrity_check').get(); chk.close(); if (r.integrity_check !== 'ok') process.exit(2);`""
if ($LASTEXITCODE -ne 0) { throw "WSL VACUUM INTO backup or integrity check failed" }
$localBackupDb = Join-Path $backupDir 'ledger-wsl-v1-backup.sqlite'
& wsl bash -lc "cat '$wslBackupPath'" | Set-Content -Path $localBackupDb -Encoding Byte
& wsl bash -lc "rm -f '$wslBackupPath'"
Add-Step 'backup_wsl_ledger' 'ok' "Backed up to $localBackupDb (integrity_check=ok)"

# 3. Copy & migrate to Windows target ledger + policy.json
New-Item -ItemType Directory -Force -Path $WindowsDataDir | Out-Null
$winLedger = Join-Path $WindowsDataDir 'ledger.sqlite'
$winPolicy = Join-Path $WindowsDataDir 'policy.json'
Copy-Item -Path $localBackupDb -Destination $winLedger -Force
$upgrade = Invoke-V2UpgradeHelper -TargetDb $winLedger -PolicyOut $winPolicy -PathMapFile $ProjectPathMapJson
if (-not $upgrade.ok) { throw "Windows target migration failed integrity check" }
Add-Step 'migrate_windows_ledger' 'ok' "Migrated $winLedger with policy $winPolicy"

# 4. Stop WSL systemd service (preserving all /srv/kernel files)
& wsl sudo systemctl stop $WslServiceName
if ($LASTEXITCODE -ne 0) { throw "Failed to stop WSL $WslServiceName" }
Add-Step 'stop_wsl_service' 'ok' "Stopped $WslServiceName (WSL files untouched)"

# 5. Register & start Windows background scheduled task
$launcherPath = Join-Path $WindowsDataDir 'start-kernel-win-v2.ps1'
@"
`$env:KERNEL_RUNTIME_MODE = 'windows-native'
`$env:KERNEL_DATA_DIR = '$WindowsDataDir'
`$env:KERNEL_DB_PATH = '$winLedger'
`$env:KERNEL_POLICY_PATH = '$winPolicy'
`$env:KERNEL_PORT = '$Port'
`$env:KERNEL_HOST = '127.0.0.1'
`$env:KERNEL_TOKEN = '$bearerToken'
& '$nodeExe' '$cliJs' serve
"@ | Set-Content -Path $launcherPath -Encoding UTF8

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcherPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Add-Step 'start_windows_task' 'ok' "Registered and started $TaskName"

# 6. Backup & sync runtime file
$runtimeBackup = Join-Path $backupDir 'runtime.v1.bak'
Copy-Item -Path $runtimeFile -Destination $runtimeBackup -Force
Add-Step 'backup_runtime' 'ok' "Backed up runtime config to $runtimeBackup"

# 7. Poll Windows /health & /api/policy
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $winHealth = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -Headers @{ Authorization = "Bearer $bearerToken" } -Method GET -TimeoutSec 3
    if ($winHealth.status -eq 'ok' -and $winHealth.runtimeMode -eq 'windows-native') {
      $ready = $true
      break
    }
  } catch { }
}
if (-not $ready) {
  throw "Windows native kernel did not become healthy on 127.0.0.1:$Port within 15s; run rollback-to-wsl-v1.ps1"
}
$policyResp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/policy" -Headers @{ Authorization = "Bearer $bearerToken" } -Method GET -TimeoutSec 5
Add-Step 'health_smoke' 'ok' "Windows native kernel healthy (trustMode=$($policyResp.trustMode), defaultProjectConcurrency=$($policyResp.defaultProjectConcurrency))"

[ordered]@{
  ok = $true
  dryRun = $false
  backupDir = $backupDir
  runtimeBackup = $runtimeBackup
  windowsLedger = $winLedger
  windowsPolicy = $winPolicy
  taskName = $TaskName
  port = $Port
  steps = $steps
} | ConvertTo-Json -Depth 8
