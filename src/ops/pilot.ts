import type { HostRunner } from '../orca/windows.js';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { readSyncedProjectBaseline, type ProjectOrigin } from '../autopilot/origin.js';
import { withKernelGit } from '../handoff/git.js';
import type { JsonValue } from '../ledger/events.js';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';
import type { OrcaAdapter } from '../orca/adapter.js';
import { OrcaStartOutcomeUnknownError, OrcaWorkerBlockedError } from '../orca/runner.js';
import { Scheduler } from '../scheduler/scheduler.js';
import { TaskStateMachine, type ExecutionInput } from '../state/state-machine.js';
import type { AcceptanceContract, CommandEvidence } from '../verify/contract.js';
import { projectContract, shrinkProjectBaseline } from '../verify/project-contract.js';
import { resolveCommandArgs } from '../verify/runner.js';
import { passedCommand, testKey, vitestReporterArg } from '../verify/vitest-baseline.js';

/** Local operator only. An initialized suite, including an empty retired list, is immutable here. */
export function initializePilotSuites(ledger: Ledger, projectId: string, requested: AcceptanceContract, approval: string) {
  if (!approval.trim() || approval.length > 500) throw new Error('A baseline approval reference is required');
  return writeTransaction(ledger.db, () => {
    const previous = projectContract(ledger, projectId);
    if (!previous || !ledger.db.prepare('SELECT 1 FROM projects WHERE id=? AND pilot_since IS NOT NULL').get(projectId)) {
      throw new Error('Registered pilot contract required');
    }
    const added: { index: number; runner: string; failures: { file: string; title: string }[] }[] = [];
    const original = requested.commands.map((command, index) => {
      const old = previous.commands[index];
      if (!old || old.knownVitestFailures || old.nodeTestBaseline) return command;
      const { knownVitestFailures, nodeTestBaseline, vitestTmpfs: _tmpfs, ...rest } = command;
      const failures = knownVitestFailures ?? nodeTestBaseline?.failures;
      if (!failures) return command;
      added.push({ index, runner: nodeTestBaseline ? 'node' : 'vitest', failures: [...failures] });
      return { ...rest, args: rest.args?.filter((arg) => arg !== vitestReporterArg) };
    });
    if (!isDeepStrictEqual(previous, { ...requested, commands: original })) {
      throw new Error('Cannot revise existing baselines or acceptance commands');
    }
    if (!added.length) throw new Error('No unconfigured test suites to initialize');
    ledger.db.prepare('UPDATE projects SET contract_json=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(requested), Date.now(), projectId);
    return ledger.appendEvent({ entityType: 'project', entityId: projectId, eventType: 'project.test_baseline_initialized',
      payload: { approval, added } });
  });
}

type BaselineCommand = Pick<CommandEvidence, 'file' | 'args' | 'cwd' | 'exitCode' | 'timedOut' | 'testRun'>;

export async function recordPilotBaseline(ledger: Ledger, projectId: string, input: JsonValue, origin?: ProjectOrigin) {
  const select = ledger.db.prepare('SELECT contract_json, pilot_since, repo_path, default_branch FROM projects WHERE id=?');
  const project = select.get(projectId);
  if (!project?.pilot_since || typeof project.contract_json !== 'string') throw new Error('The project has no pilot acceptance contract');
  const report = input as { commit: string; commands: CommandEvidence[]; protectedFingerprints: Record<string, string> } | null;
  if (!report || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(report.commit)
    || !Array.isArray(report.commands) || !report.commands.length
    || !report.protectedFingerprints || Array.isArray(report.protectedFingerprints) || typeof report.protectedFingerprints !== 'object'
    || Object.values(report.protectedFingerprints).some((value) => !/^[a-f0-9]{64}$/.test(value))) {
    throw new Error('Invalid pilot baseline report');
  }
  const repo = String(project.repo_path);
  const branch = String(project.default_branch);
  const synced = origin ? await readSyncedProjectBaseline(repo, branch, origin) : undefined;
  const actual = synced?.commit ?? await withKernelGit(undefined, (git) => git.commitOid(repo, `refs/heads/${branch}`));
  if (report.commit !== actual) throw new Error('The baseline report commit must match the current integration branch');
  return writeTransaction(ledger.db, () => {
    const current = select.get(projectId);
    if (!current?.pilot_since || typeof current.contract_json !== 'string') throw new Error('The project has no pilot acceptance contract');
    if (current.repo_path !== project.repo_path || current.default_branch !== project.default_branch) {
      throw new Error('The registered integration branch changed while recording the baseline');
    }
    const contract = JSON.parse(current.contract_json) as AcceptanceContract;
    const commands = report.commands.map<BaselineCommand>(({ file, args, cwd, exitCode, timedOut, testRun }, index) => {
      const expected = contract.commands[index];
      if (!expected || file !== expected.file || JSON.stringify(args) !== JSON.stringify(resolveCommandArgs(expected, actual).args)
        || cwd !== (expected.cwd ?? '.')
        || (exitCode !== null && !Number.isSafeInteger(exitCode)) || (timedOut !== undefined && typeof timedOut !== 'boolean')) {
        throw new Error('Baseline command does not match the registered contract');
      }
      const result = { file, args, cwd, exitCode, timedOut: timedOut === true };
      const known = expected.knownVitestFailures ?? expected.nodeTestBaseline?.failures;
      if (known === undefined) {
        if (testRun !== undefined) throw new Error('The registered command does not permit known failures');
        return result;
      }
      const allowed = new Set(known.map(testKey));
      const validReport = testRun && !testRun.partial && Number.isSafeInteger(testRun.executed) && testRun.executed > 0 && Array.isArray(testRun.failures)
        && testRun.executed >= known.length && new Set(testRun.failures.map(testKey)).size === testRun.failures.length
        && testRun.failures.every((test) => allowed.has(testKey(test)))
        && exitCode === (testRun.failures.length ? 1 : 0);
      return { ...result, testRun: { failures: testRun?.failures ?? [], executed: testRun?.executed ?? 0,
        passed: Boolean(validReport && testRun.passed === true), ...(testRun?.reason ? { reason: testRun.reason } : {}) } };
    });
    const ok = commands.length === contract.commands.length && commands.every(passedCommand);
    if (ok) shrinkProjectBaseline(ledger, projectId, report.commit, contract, commands);
    return ledger.appendEvent({ entityType: 'project', entityId: projectId, eventType: 'pilot.baseline_checked',
      payload: { ok, commit: report.commit, ...(synced ? { sourceRef: synced.sourceRef, branch: synced.branch } : {}),
        commands, protectedFingerprints: report.protectedFingerprints } });
  });
}

const ownerId = 'kernel-pilot';
const leaseDurationMs = 600_000;
type ProbeOrca = Pick<OrcaAdapter, 'startWorker' | 'waitForWorkerSettlement'> & Partial<Pick<OrcaAdapter, 'findRepoId'>>;

export function rejectUnstartedProbe(ledger: Ledger, taskId: string, detail: string) {
  return writeTransaction(ledger.db, () => {
    const state = new TaskStateMachine(ledger);
    const task = state.getTask(taskId);
    const row = ledger.db.prepare(`
      SELECT e.id,e.provider,e.model,e.worktree_path AS worktreePath,e.base_commit AS baseCommit,e.started_at AS startedAt
      FROM executions e JOIN tasks t ON t.id=e.task_id WHERE t.id=? AND e.fencing_token=?
      AND e.status='starting' AND e.dispatch_id IS NULL AND e.orca_run_id IS NULL
      AND json_extract(t.spec_json, '$.kind')='read_only_probe'
    `).get(taskId, task.fencingToken) as Omit<ExecutionInput, 'status'> | undefined;
    if (!row || task.status !== 'claimed' || task.leaseOwner !== ownerId || !detail.trim() || detail.length > 1000) {
      throw new Error('A claimed, undispatched probe and confirmed rejection evidence are required');
    }
    const nowMs = Date.now();
    const credentials = { ownerId, fencingToken: task.fencingToken, nowMs };
    state.recordExecution(taskId, { ...row, status: 'failed', finishedAt: nowMs, summary: { reason: 'start_rejected', detail } }, credentials);
    return state.transitionTask(taskId, 'failed', credentials);
  });
}

export async function runPilotProbe(ledger: Ledger, orca: ProbeOrca, taskId: string, worktree: string,
  host?: HostRunner, origins?: ReadonlyMap<string, ProjectOrigin>) {
  const project = ledger.db.prepare(`
    SELECT p.id AS projectId, p.repo_path AS repoPath, p.default_branch AS branch, p.execution_environment AS environment, p.orca_repo AS selector FROM projects p JOIN tasks t ON t.project_id=p.id
    WHERE t.id=? AND p.pilot_since IS NOT NULL AND json_extract(t.spec_json, '$.kind')='read_only_probe'
  `).get(taskId) as { projectId: string; repoPath: string; branch: string; environment: string; selector: string | null } | undefined;
  if (!project) throw new Error('An enqueued pilot read-only probe is required');
  const remote = project.environment !== 'wsl-local';
  const origin = origins?.get(project.projectId);
  const repoId = remote && origin && project.selector ? await orca.findRepoId?.(origin.repoPath, project.selector) : undefined;
  if (remote && (!host || !origin || !repoId || worktree !== 'id:' + repoId + '::' + origin.repoPath)) {
    throw new Error('Select the exact registered host checkout and configured runner');
  }
  const repoPath = remote ? origin!.repoPath : realpathSync(project.repoPath);
  if (!worktree.startsWith('id:') || worktree.split('::').at(-1) !== repoPath) {
    throw new Error('Select the registered pilot checkout by its exact Orca worktree ID');
  }
  return withKernelGit(undefined, async (git) => {
    const before = remote ? await host!.inspect(repoPath) : undefined;
    const baseCommit = before?.head ?? await git.commitOid(repoPath, 'HEAD');
    const branchHead = remote ? (await readSyncedProjectBaseline(project.repoPath, project.branch, origin!)).commit
      : await git.commitOid(repoPath, `refs/heads/${project.branch}`);
    const baseline = ledger.db.prepare(`
      SELECT seq, json_extract(payload_json, '$.ok') AS ok FROM events WHERE entity_id=? AND entity_type='project'
      AND event_type='pilot.baseline_checked' AND json_extract(payload_json, '$.commit')=? ORDER BY seq DESC LIMIT 1
    `).get(project.projectId, baseCommit);
    const clean = async () => !(await git.run(repoPath, ['--no-optional-locks', 'status', '--porcelain=v1', '-z',
      '--untracked-files=all', '--ignored']));
    if (branchHead !== baseCommit || !baseline || (before ? !before.clean || before.branch !== project.branch || baseline.ok !== 1 : !(await clean()))) {
      throw new Error('The clean pilot checkout must match a recorded integration-branch baseline');
    }
    const files = before?.files ?? (await git.run(repoPath, ['ls-files', '-z'])).split('\0').length - 1;
    const state = new TaskStateMachine(ledger);
    const startedAt = Date.now();
    const { plan, execution, credentials } = writeTransaction(ledger.db, () => {
      if (ledger.db.prepare('SELECT 1 FROM executions WHERE task_id=?').get(taskId)) {
        throw new Error('This probe already has a dispatch attempt');
      }
      const tick = new Scheduler(ledger, { ownerId, leaseDurationMs }).tick(startedAt, taskId);
      const plan = tick.dispatches[0];
      if (!plan) throw new Error(`Probe was not admitted (${tick.blockedReason ?? tick.skipped[0]?.reason ?? 'task ineligible'})`);
      const credentials = { ownerId, fencingToken: plan.task.fencingToken };
      const execution: ExecutionInput = { id: `${taskId}/${plan.task.fencingToken}`, provider: plan.provider, model: plan.model ?? null,
        status: 'starting', executionEnvironment: project.environment, worktreePath: repoPath, baseCommit, startedAt };
      state.recordExecution(taskId, execution, { ...credentials, nowMs: startedAt });
      return { plan, execution, credentials };
    });
    try {
      const worker = await orca.startWorker({
        taskId, fencingToken: credentials.fencingToken, agent: plan.provider, worktree,
        ...(plan.model ? { model: plan.model } : {}), ...(plan.effort ? { effort: plan.effort } : {}),
        spec: remote ? 'Read-only Windows probe. Only count files with (git ls-files | Measure-Object).Count and send worker_done with TRACKED_FILES=<integer>. No edits, builds, devices, ADB, network, or other repo operations.'
          : 'Read-only smoke probe. Run git ls-files | wc -l and send worker_done with a sentence containing TRACKED_FILES=<integer>. Do not write, install, commit, or use external services.',
        keepOpen: !remote,
      });
      execution.dispatchId = worker.dispatchId;
      execution.orcaRunId = worker.runId ?? null;
      writeTransaction(ledger.db, () => {
        state.recordExecution(taskId, { ...execution, status: 'running' }, credentials);
        state.transitionTask(taskId, 'running', credentials);
      });
    } catch (error) {
      if (error instanceof OrcaStartOutcomeUnknownError || error instanceof OrcaWorkerBlockedError) {
        state.recordExecution(taskId, { ...execution, dispatchId: error.dispatchId ?? null,
          orcaRunId: error instanceof OrcaStartOutcomeUnknownError ? error.runId ?? null : null }, credentials);
      }
      throw error;
    }
    if (!execution.orcaRunId || !execution.dispatchId) throw new Error('Orca did not return the probe run and dispatch IDs');
    const receipt = await orca.waitForWorkerSettlement(execution.orcaRunId, execution.dispatchId, 360_000);
    if (!receipt || receipt.type !== 'worker_done') throw new Error(`No worker_done for ${execution.dispatchId}`);
    const count = /\bTRACKED_FILES=(\d+)\b/.exec(receipt.body ?? '')?.[1];
    const reported = count === undefined ? null : Number(count);
    const after = remote ? await host!.inspect(repoPath) : undefined;
    const passed = receipt.payload.outcome === 'succeeded' && reported === files
      && (after ? after.clean && after.branch === project.branch && after.head === baseCommit && after.files === files
        : await git.commitOid(repoPath, 'HEAD') === baseCommit && await clean());
    const task = state.settleReadOnlyProbe(taskId, { ...execution, finishedAt: Date.now() }, { id: receipt.id, count: reported },
      passed, credentials);
    return { taskId, status: task.status, passed, baselinePassed: baseline.ok === 1,
      baselineSeq: Number(baseline.seq), dispatchId: execution.dispatchId, runId: execution.orcaRunId, receiptId: receipt.id,
      commit: baseCommit, trackedFiles: reported };
  });
}
