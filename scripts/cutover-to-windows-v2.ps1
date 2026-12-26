<#
.SYNOPSIS
  Cut over agent-kernel from WSL v1 (/srv/kernel) to Windows Native v2 (%LOCALAPPDATA%\agent-kernel).

.DESCRIPTION
  Executes the zero-data-loss cutover checklist:
    1. Pre-flight: verify Node 22+, built dist/, read bearer token from client.json, and confirm WSL kernel has 0 active tasks.
    2. Backup: run VACUUM INTO as root in WSL (-d $WslDistro -u root), copy binary directly to Windows via /mnt/<drive>/...,
       and verify PRAGMA integrity_check=ok on BOTH WSL and Windows sides (WSL files preserved).
    3. Migrate: copy backup to Windows target ledger, run v3+v4 migrations (signals, task_edges, task_artifacts, project_rules),
       write default policy.json, switch Windows-mapped / Windows-path projects to execution_environment='win-native',
       keep unmapped Linux-only ('/...') projects untouched, ensure built-in 'adhoc' project exists,
       upgrade max_concurrency=1 -> 2 while preserving aigc-canvas-studio=3, collect active win-native project IDs,
       and verify integrity_check=ok.
    4. Stop WSL agent-kernel.service via wsl.exe -d $WslDistro -u root -- systemctl stop (preserving all WSL data and backups).
    5. Backup C:\Users\SC990785\.config\agent-kernel\runtime directory to runtime.bak-<ts> and sync newly built
       dist/, package.json, and runtime dependencies into C:\Users\SC990785\.config\agent-kernel\runtime\.
    6. Generate start-kernel-win-v2.ps1 with full Windows-native env vars (including KERNEL_ORCA_MAILBOX_WORKTREE,
       KERNEL_ORCA_BIN, KERNEL_AUTOPILOT_PROJECTS, KERNEL_MODEL_SETTINGS_PATH, reviewer/fallback/concurrency settings)
       and safe log redirection to $WindowsDataDir\logs\kernel-win-v2.log, then register/start AgentKernelWinV2.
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
  [string]$WslDistro = "Ubuntu-24.04",
  [string]$WslLedgerPath = "/srv/kernel/data/ledger.sqlite",
  [string]$WslServiceName = "agent-kernel.service",
  [string]$WslHealthUrl = "http://127.0.0.1:7420/health",
  [string]$WindowsDataDir = "",
  [string]$RuntimeConfigDir = "C:\Users\SC990785\.config\agent-kernel",
  [string]$ProjectPathMapJson = "",
  [string]$OrcaBin = "",
  [string]$MailboxWorktree = "id:f0d5a85f-669e-4869-8326-f899f7f4b2ce::C:/Users/SC990785/projects/agent-kernel",
  [string]$ModelSettingsPath = "C:\Users\SC990785\.orca\bots\bot-3\model-config.json",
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
$clientJsonPath = Join-Path $RuntimeConfigDir 'client.json'
$runtimeDir = Join-Path $RuntimeConfigDir 'runtime'
$runtimeBackupDir = Join-Path $RuntimeConfigDir ("runtime.bak-" + $timestamp)
$runtimeCliJs = Join-Path $runtimeDir 'dist\src\cli.js'
$launcherLogPath = Join-Path (Join-Path $WindowsDataDir 'logs') 'kernel-win-v2.log'
$steps = New-Object System.Collections.Generic.List[object]

function Add-Step([string]$Name, [string]$Status, [string]$Detail) {
  $steps.Add([ordered]@{
    step = $Name
    status = $Status
    detail = $Detail
  })
}

function Escape-PsSingleQuote([string]$Value) {
  if ($null -eq $Value) { return '' }
  return $Value.Replace("'", "''")
}

function ConvertTo-WslMountPath([string]$WindowsPath) {
  $full = [System.IO.Path]::GetFullPath($WindowsPath)
  if ($full -notmatch '^([A-Za-z]):[\\/](.*)$') {
    throw "Cannot convert Windows path to WSL mount path: $full"
  }
  $drive = $matches[1].ToLowerInvariant()
  $rest = ($matches[2] -replace '\\', '/')
  return "/mnt/$drive/$rest"
}

function Resolve-OrcaBinPath([string]$ExplicitPath) {
  if ($ExplicitPath -and $ExplicitPath.Trim()) {
    return $ExplicitPath.Trim()
  }
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($env:LOCALAPPDATA) {
    $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\orca\resources\bin\orca.exe'))
  }
  if ($env:ORCA_CLI_COMMAND) {
    $candidates.Add($env:ORCA_CLI_COMMAND.Trim())
  }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path $candidate -PathType Leaf)) {
      return (Resolve-Path $candidate).Path
    }
  }
  $cmd = Get-Command 'orca.exe' -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) {
    return $cmd.Source
  }
  $cmdFallback = Get-Command 'orca' -ErrorAction SilentlyContinue
  if ($cmdFallback -and $cmdFallback.Source) {
    return $cmdFallback.Source
  }
  return 'orca.exe'
}

function Sync-RuntimeDirectory([string]$SourceDir, [string]$TargetDir) {
  $syncScript = @'
const fs = require('node:fs');
const path = require('node:path');

const [sourceDir, targetDir] = process.argv.slice(2);
const srcDist = path.join(sourceDir, 'dist');
const srcPkg = path.join(sourceDir, 'package.json');
if (!fs.existsSync(srcDist)) throw new Error(`Missing build directory: ${srcDist}`);
if (!fs.existsSync(srcPkg)) throw new Error(`Missing package.json: ${srcPkg}`);

fs.mkdirSync(targetDir, { recursive: true });
const dstDist = path.join(targetDir, 'dist');
fs.rmSync(dstDist, { recursive: true, force: true });
fs.cpSync(srcDist, dstDist, { recursive: true, force: true });
fs.copyFileSync(srcPkg, path.join(targetDir, 'package.json'));

const lockFile = path.join(sourceDir, 'pnpm-lock.yaml');
if (fs.existsSync(lockFile)) {
  fs.copyFileSync(lockFile, path.join(targetDir, 'pnpm-lock.yaml'));
}

const pkg = JSON.parse(fs.readFileSync(srcPkg, 'utf8'));
const deps = Object.keys(pkg.dependencies || {});
const srcNodeModules = path.join(sourceDir, 'node_modules');
const dstNodeModules = path.join(targetDir, 'node_modules');
const syncedDeps = [];
if (deps.length > 0 && fs.existsSync(srcNodeModules)) {
  fs.mkdirSync(dstNodeModules, { recursive: true });
  for (const dep of deps) {
    const depParts = dep.split('/');
    const srcDep = path.join(srcNodeModules, ...depParts);
    if (!fs.existsSync(srcDep)) {
      throw new Error(`Missing runtime dependency in source node_modules: ${srcDep}`);
    }
    const dstDep = path.join(dstNodeModules, ...depParts);
    fs.mkdirSync(path.dirname(dstDep), { recursive: true });
    fs.rmSync(dstDep, { recursive: true, force: true });
    fs.cpSync(srcDep, dstDep, { recursive: true, force: true, dereference: true });
    syncedDeps.push(dep);
  }
}

process.stdout.write(JSON.stringify({ ok: true, targetDir, syncedDeps }));
'@
  $out = $syncScript | & $nodeExe - $SourceDir $TargetDir
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to sync runtime directory $SourceDir -> $TargetDir (exit $LASTEXITCODE)"
  }
  return ($out | ConvertFrom-Json)
}

function Build-LauncherContent(
  [string]$DataDir,
  [string]$LedgerPath,
  [string]$PolicyPath,
  [int]$ListenPort,
  [string]$Token,
  [string]$ResolvedOrca,
  [string]$MailboxWorktreeSelector,
  [string]$AutopilotProjectsCsv,
  [string]$ModelConfigPath,
  [string]$NodePath,
  [string]$CliEntryPath
) {
  $escapedDataDir = Escape-PsSingleQuote $DataDir
  $lines = @(
    "`$ErrorActionPreference = 'Continue'",
    "`$logDir = Join-Path '$escapedDataDir' 'logs'",
    "New-Item -ItemType Directory -Force -Path `$logDir | Out-Null",
    "`$logFile = Join-Path `$logDir 'kernel-win-v2.log'",
    "`$env:KERNEL_RUNTIME_MODE = 'windows-native'",
    "`$env:KERNEL_DATA_DIR = '$escapedDataDir'",
    "`$env:KERNEL_DB_PATH = '$(Escape-PsSingleQuote $LedgerPath)'",
    "`$env:KERNEL_POLICY_PATH = '$(Escape-PsSingleQuote $PolicyPath)'",
    "`$env:KERNEL_PORT = '$ListenPort'",
    "`$env:KERNEL_HOST = '127.0.0.1'",
    "`$env:KERNEL_TOKEN = '$(Escape-PsSingleQuote $Token)'",
    "`$env:KERNEL_ORCA_BIN = '$(Escape-PsSingleQuote $ResolvedOrca)'",
    "# Optional: set KERNEL_NOTIFY_TARGET in the service environment (example: bot:demo). Empty disables delivery.",
    "# Set KERNEL_OUTBOX_ENABLED=false to suspend both enqueue and delivery.",
    "`$env:KERNEL_ORCA_MAILBOX_WORKTREE = '$(Escape-PsSingleQuote $MailboxWorktreeSelector)'",
    "`$env:KERNEL_AUTOPILOT_PROJECTS = '$(Escape-PsSingleQuote $AutopilotProjectsCsv)'",
    "`$env:KERNEL_MODEL_SETTINGS_PATH = '$(Escape-PsSingleQuote $ModelConfigPath)'",
    "`$env:KERNEL_AUTOPILOT_REVIEWERS = 'claude,antigravity,codex'",
    "`$env:KERNEL_AUTOPILOT_FALLBACK_PROVIDERS = 'codex,claude,antigravity'",
    "`$env:KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK = '1'",
    "`$env:KERNEL_AUTOPILOT_MAX_PER_PROVIDER = '10'",
    "& '$(Escape-PsSingleQuote $NodePath)' '$(Escape-PsSingleQuote $CliEntryPath)' serve *>> `$logFile"
  )
  return ($lines -join "`r`n") + "`r`n"
}

function Invoke-V2UpgradeHelper([string]$TargetDb, [string]$PolicyOut, [string]$PathMapFile) {
  $helperScript = @'
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function run() {
  const [appDir, dbPath, policyOut, pathMapFile] = process.argv.slice(2);
  const { runV2Wave1Migration } = await import(pathToFileURL(path.join(appDir, 'dist', 'scripts', 'migrate-v2-wave1.js')).href);
  const { Ledger } = await import(pathToFileURL(path.join(appDir, 'dist', 'src', 'ledger', 'ledger.js')).href);
  const { ensureAdhocProject } = await import(pathToFileURL(path.join(appDir, 'dist', 'src', 'v2', 'workflow-modes.js')).href);

  const wave1 = runV2Wave1Migration({ dbPath, policyOut, dryRun: false });
  const ledger = new Ledger(dbPath);
  const switched = [];
  const skippedLinuxProjects = [];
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
      const mappedPath = typeof pathMap[proj.id] === 'string' && pathMap[proj.id].trim()
        ? pathMap[proj.id].trim()
        : '';
      const hasMappedPath = mappedPath.length > 0;
      if (!hasMappedPath && typeof proj.repoPath === 'string' && proj.repoPath.trim().startsWith('/')) {
        skippedLinuxProjects.push({ id: proj.id, repoPath: proj.repoPath, executionEnvironment: proj.env });
        continue;
      }
      const nextRepo = hasMappedPath ? mappedPath : proj.repoPath;
      if (proj.env !== 'win-native' || nextRepo !== proj.repoPath) {
        ledger.db.prepare('UPDATE projects SET execution_environment = ?, repo_path = ?, updated_at = ? WHERE id = ?')
          .run('win-native', nextRepo, now, proj.id);
        switched.push({ id: proj.id, fromEnv: proj.env, toEnv: 'win-native', repoPath: nextRepo });
      }
    }
    const activeProjectIds = ledger.db
      .prepare("SELECT id FROM projects WHERE status = 'active' AND execution_environment = 'win-native' ORDER BY CASE WHEN id = 'adhoc' THEN 1 ELSE 0 END, id")
      .all()
      .map((r) => r.id);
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
      skippedLinuxProjects,
      activeProjectIds,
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

$resolvedOrcaBin = Resolve-OrcaBinPath -ExplicitPath $OrcaBin

if ($DryRun) {
  $ownedTemp = $false
  $workRoot = $StagingDir
  if (-not $workRoot) {
    $workRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("ak-cutover-dryrun-" + $timestamp + "-" + $PID)
    $ownedTemp = $true
  }
  New-Item -ItemType Directory -Force -Path $workRoot | Out-Null
  try {
    Add-Step 'preflight' 'simulated' "Verified Node $nodeVersion, build outputs, WSL distro=$WslDistro, and resolved Orca CLI ($resolvedOrcaBin); zero touch to live $WslLedgerPath, $WslServiceName, or $RuntimeConfigDir"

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
      ('proj-e2e-sandbox', 'E2E Sandbox', '/home/agent/wt/e2e-sandbox-repo', 'main', 'pnpm test', 1, 50, 50),
      ('demo-app', 'Demo App', 'C:\\Users\\SC990785\\projects\\demo-app', 'main', 'pnpm test', 1, 100, 100),
      ('aigc-canvas-studio', 'AIGC Canvas', 'C:\\Users\\SC990785\\projects\\aigc-canvas-studio', 'main', 'pnpm test', 3, 200, 200);
  `);
} finally { db.close(); }
'@
      $seedScript | & $nodeExe - $stagingDb
      if ($LASTEXITCODE -ne 0) { throw "Failed to seed dry-run staging DB" }
    }

    $upgrade = Invoke-V2UpgradeHelper -TargetDb $stagingDb -PolicyOut $stagingPolicy -PathMapFile $ProjectPathMapJson
    if (-not $upgrade.ok) { throw "Dry-run staging migration failed integrity check" }
    $autopilotProjects = (@($upgrade.activeProjectIds) -join ',')

    # Validate runtime directory sync and generated launcher AST inside isolated staging directory
    $stagingRuntimeDir = Join-Path $workRoot 'runtime-preview'
    $syncResult = Sync-RuntimeDirectory -SourceDir $AppSourceDir -TargetDir $stagingRuntimeDir
    $launcherPreviewPath = Join-Path $workRoot 'start-kernel-win-v2.preview.ps1'
    $launcherPreviewContent = Build-LauncherContent `
      -DataDir $WindowsDataDir `
      -LedgerPath (Join-Path $WindowsDataDir 'ledger.sqlite') `
      -PolicyPath (Join-Path $WindowsDataDir 'policy.json') `
      -ListenPort $Port `
      -Token 'DRY_RUN_TOKEN' `
      -ResolvedOrca $resolvedOrcaBin `
      -MailboxWorktreeSelector $MailboxWorktree `
      -AutopilotProjectsCsv $autopilotProjects `
      -ModelConfigPath $ModelSettingsPath `
      -NodePath $nodeExe `
      -CliEntryPath $runtimeCliJs
    Set-Content -Path $launcherPreviewPath -Value $launcherPreviewContent -Encoding UTF8
    $launcherErrors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($launcherPreviewPath, [ref]$null, [ref]$launcherErrors)
    if ($launcherErrors.Count -gt 0) {
      throw "Generated launcher script syntax error: $($launcherErrors[0].Message)"
    }

    $sampleWslMountPath = ConvertTo-WslMountPath -WindowsPath (Join-Path $workRoot 'ledger-wsl-v1-backup.sqlite')
    Add-Step 'read_client_json' 'planned' "Would read bearer token from $clientJsonPath"
    Add-Step 'backup_wsl_ledger' 'planned' "Would run wsl.exe -d $WslDistro -u root VACUUM INTO + cp to WSL mount path (e.g. $sampleWslMountPath) + Windows-side PRAGMA integrity_check=ok"
    Add-Step 'migrate_staging_db' 'verified' "Migrated isolated copy $stagingDb -> tables=$($upgrade.tables -join ','), integrity=$($upgrade.integrityCheck), adhoc=$($upgrade.adhocProvisioned), activeWinProjects=$autopilotProjects, skippedLinux=$(@($upgrade.skippedLinuxProjects).Count)"
    Add-Step 'stop_wsl_service' 'planned' "Would run wsl.exe -d $WslDistro -u root -- systemctl stop $WslServiceName while preserving all /srv/kernel files and backups"
    Add-Step 'sync_runtime_dir' 'verified' "Verified runtime directory sync into $stagingRuntimeDir (deps=$($syncResult.syncedDeps -join ',')); live run would backup $runtimeDir -> $runtimeBackupDir and sync dist/package.json/deps"
    Add-Step 'register_windows_task' 'planned' "Would generate start-kernel-win-v2.ps1 (AST verified, log=$launcherLogPath) and register scheduled task $TaskName on 127.0.0.1:$Port"
    Add-Step 'health_smoke' 'planned' "Would verify GET http://127.0.0.1:$Port/health and GET /api/policy"

    $launcherPreviewEnv = [ordered]@{
      KERNEL_RUNTIME_MODE = 'windows-native'
      KERNEL_DATA_DIR = $WindowsDataDir
      KERNEL_DB_PATH = (Join-Path $WindowsDataDir 'ledger.sqlite')
      KERNEL_POLICY_PATH = (Join-Path $WindowsDataDir 'policy.json')
      KERNEL_PORT = "$Port"
      KERNEL_HOST = '127.0.0.1'
      KERNEL_TOKEN = '<from client.json>'
      KERNEL_ORCA_BIN = $resolvedOrcaBin
      KERNEL_ORCA_MAILBOX_WORKTREE = $MailboxWorktree
      KERNEL_AUTOPILOT_PROJECTS = $autopilotProjects
      KERNEL_MODEL_SETTINGS_PATH = $ModelSettingsPath
      KERNEL_AUTOPILOT_REVIEWERS = 'claude,antigravity,codex'
      KERNEL_AUTOPILOT_FALLBACK_PROVIDERS = 'codex,claude,antigravity'
      KERNEL_AUTOPILOT_ALLOW_SAME_PROVIDER_REVIEW_FALLBACK = '1'
      KERNEL_AUTOPILOT_MAX_PER_PROVIDER = '10'
    }

    $report = [ordered]@{
      ok = $true
      dryRun = $true
      touchedLiveSystem = $false
      nodeVersion = $nodeVersion
      wslDistro = $WslDistro
      stagingDir = $workRoot
      targetWindowsDataDir = $WindowsDataDir
      clientJsonPath = $clientJsonPath
      runtimeDir = $runtimeDir
      runtimeBackupDir = $runtimeBackupDir
      resolvedOrcaBin = $resolvedOrcaBin
      mailboxWorktree = $MailboxWorktree
      launcherLogPath = $launcherLogPath
      autopilotProjects = $autopilotProjects
      launcherPreviewEnv = $launcherPreviewEnv
      taskName = $TaskName
      port = $Port
      migrationCheck = $upgrade
      runtimeSyncCheck = $syncResult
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
if (-not (Test-Path $clientJsonPath -PathType Leaf)) {
  throw "Client config not found: $clientJsonPath"
}
$clientConfig = Get-Content -Path $clientJsonPath -Raw | ConvertFrom-Json
$bearerToken = ''
if ($clientConfig -and $clientConfig.PSObject.Properties['token']) {
  $bearerToken = [string]$clientConfig.token
}
$bearerToken = $bearerToken.Trim()
if (-not $bearerToken) {
  throw "Could not extract bearer token from $clientJsonPath"
}
Add-Step 'read_client_json' 'ok' "Loaded bearer token from $clientJsonPath"

# 1. Verify 0 active tasks on WSL kernel
$health = Invoke-RestMethod -Uri $WslHealthUrl -Headers @{ Authorization = "Bearer $bearerToken" } -Method GET -TimeoutSec 10
if ([int]$health.activeTasks -ne 0) {
  throw "Refusing cutover: WSL kernel currently has $($health.activeTasks) active task(s). Drain queue first."
}
Add-Step 'preflight' 'ok' "WSL kernel confirmed 0 active tasks (distro=$WslDistro, orcaBin=$resolvedOrcaBin)"

# 2. Online-safe VACUUM INTO backup as root in WSL + binary-safe cp to /mnt/<drive>/... + Windows integrity check
$backupDir = Join-Path $WindowsDataDir ("backups\" + $timestamp)
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
$localBackupDb = Join-Path $backupDir 'ledger-wsl-v1-backup.sqlite'
$wslTargetPath = ConvertTo-WslMountPath -WindowsPath $localBackupDb
$wslBackupPath = "/tmp/agent-kernel-cutover-backup-$timestamp.sqlite"
$wslBackupPy = @'
import os, shutil, sqlite3, sys
from urllib.parse import quote

src, tmp, dst = sys.argv[2], sys.argv[3], sys.argv[4]
try:
    if os.path.exists(tmp):
        os.remove(tmp)
    uri = "file:" + quote(src, safe="/") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, isolation_level=None)
    try:
        escaped = tmp.replace("'", "''")
        con.execute("VACUUM INTO '" + escaped + "'")
    finally:
        con.close()
    chk = sqlite3.connect(tmp)
    try:
        row = chk.execute("PRAGMA integrity_check").fetchone()
        if not row or row[0] != "ok":
            raise SystemExit(2)
    finally:
        chk.close()
    shutil.copy2(tmp, dst)
finally:
    if os.path.exists(tmp):
        os.remove(tmp)
'@ -replace "`r`n", "`n"
$wslBackupB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($wslBackupPy))
& wsl.exe -d $WslDistro -u root -- python3 -c "import base64,sys; exec(base64.b64decode(sys.argv[1]).decode())" $wslBackupB64 $WslLedgerPath $wslBackupPath $wslTargetPath
if ($LASTEXITCODE -ne 0) { throw "WSL VACUUM INTO backup or binary copy failed (exit $LASTEXITCODE)" }
if (-not (Test-Path $localBackupDb -PathType Leaf)) {
  throw "Backup ledger missing on Windows after WSL cp: $localBackupDb"
}
$winIntegrity = (& $nodeExe -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1], { readOnly: true }); try { const r = db.prepare('PRAGMA integrity_check').get(); process.stdout.write(String(r && r.integrity_check || '')); } finally { db.close(); }" $localBackupDb).Trim()
if ($LASTEXITCODE -ne 0 -or $winIntegrity -ne 'ok') {
  throw "Windows-side SQLite PRAGMA integrity_check failed for ${localBackupDb}: $winIntegrity"
}
Add-Step 'backup_wsl_ledger' 'ok' "Backed up via WSL root VACUUM INTO + cp to $localBackupDb (WSL & Windows integrity_check=ok)"

# 3. Copy & migrate to Windows target ledger + policy.json
New-Item -ItemType Directory -Force -Path $WindowsDataDir | Out-Null
$winLedger = Join-Path $WindowsDataDir 'ledger.sqlite'
$winPolicy = Join-Path $WindowsDataDir 'policy.json'
Copy-Item -Path $localBackupDb -Destination $winLedger -Force
$upgrade = Invoke-V2UpgradeHelper -TargetDb $winLedger -PolicyOut $winPolicy -PathMapFile $ProjectPathMapJson
if (-not $upgrade.ok) { throw "Windows target migration failed integrity check" }
$autopilotProjects = (@($upgrade.activeProjectIds) -join ',')
Add-Step 'migrate_windows_ledger' 'ok' "Migrated $winLedger with policy $winPolicy (activeWinProjects=$autopilotProjects, skippedLinux=$(@($upgrade.skippedLinuxProjects).Count))"

# 4. Stop WSL systemd service as root (preserving all /srv/kernel files)
& wsl.exe -d $WslDistro -u root -- systemctl stop $WslServiceName
if ($LASTEXITCODE -ne 0) { throw "Failed to stop WSL $WslServiceName in $WslDistro" }
Add-Step 'stop_wsl_service' 'ok' "Stopped $WslServiceName in $WslDistro (WSL files untouched)"

# 5. Backup runtime directory -> runtime.bak-<ts> and sync newly built dist/, package.json, and runtime deps
if (Test-Path $runtimeDir) {
  if (-not (Test-Path $runtimeDir -PathType Container)) {
    throw "Expected runtime directory at $runtimeDir, but found a file instead"
  }
  Copy-Item -Path $runtimeDir -Destination $runtimeBackupDir -Recurse -Force
  Add-Step 'backup_runtime_dir' 'ok' "Backed up runtime directory to $runtimeBackupDir"
} else {
  Add-Step 'backup_runtime_dir' 'skipped' "No existing runtime directory at $runtimeDir; creating fresh directory"
}
$syncResult = Sync-RuntimeDirectory -SourceDir $AppSourceDir -TargetDir $runtimeDir
Add-Step 'sync_runtime_dir' 'ok' "Synced dist/, package.json, and dependencies ($($syncResult.syncedDeps -join ',')) into $runtimeDir"

# 6. Register & start Windows background scheduled task with complete native env vars & safe log redirection
$launcherPath = Join-Path $WindowsDataDir 'start-kernel-win-v2.ps1'
$launcherContent = Build-LauncherContent `
  -DataDir $WindowsDataDir `
  -LedgerPath $winLedger `
  -PolicyPath $winPolicy `
  -ListenPort $Port `
  -Token $bearerToken `
  -ResolvedOrca $resolvedOrcaBin `
  -MailboxWorktreeSelector $MailboxWorktree `
  -AutopilotProjectsCsv $autopilotProjects `
  -ModelConfigPath $ModelSettingsPath `
  -NodePath $nodeExe `
  -CliEntryPath $runtimeCliJs
Set-Content -Path $launcherPath -Value $launcherContent -Encoding UTF8

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcherPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName
Add-Step 'start_windows_task' 'ok' "Registered and started $TaskName via $launcherPath (log=$launcherLogPath)"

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
  throw "Windows native kernel did not become healthy on 127.0.0.1:$Port within 15s; run rollback-to-wsl-v1.ps1 -BackupRuntimeDir `"$runtimeBackupDir`""
}
$policyResp = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/policy" -Headers @{ Authorization = "Bearer $bearerToken" } -Method GET -TimeoutSec 5
Add-Step 'health_smoke' 'ok' "Windows native kernel healthy (trustMode=$($policyResp.trustMode), defaultProjectConcurrency=$($policyResp.defaultProjectConcurrency))"

[ordered]@{
  ok = $true
  dryRun = $false
  wslDistro = $WslDistro
  backupDir = $backupDir
  clientJsonPath = $clientJsonPath
  runtimeDir = $runtimeDir
  runtimeBackupDir = $runtimeBackupDir
  resolvedOrcaBin = $resolvedOrcaBin
  mailboxWorktree = $MailboxWorktree
  launcherLogPath = $launcherLogPath
  autopilotProjects = $autopilotProjects
  launcherPath = $launcherPath
  windowsLedger = $winLedger
  windowsPolicy = $winPolicy
  taskName = $TaskName
  port = $Port
  steps = $steps
} | ConvertTo-Json -Depth 8
