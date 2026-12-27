import { successor } from '../orca/observation.js';
import { OrcaAdapter, type OrcaAdapterOptions } from '../orca/adapter.js';
import { ExecFileOrcaCommandRunner, OrcaCommandError, record, string, type OrcaRecord } from '../orca/runner.js';

export interface ObservedWorker {
  dispatchId: string;
  state: 'live' | 'exited' | 'missing' | 'unknown';
  terminalState?: string;
  dispatchState?: string;
  handedOnTo?: string;
  runId?: string;
  followUpOf?: string;
}

export interface ReconcileOrca {
  listWorkers(): Promise<ObservedWorker[]>;
  inspectWorker(dispatchId: string): Promise<ObservedWorker>;
  stopWorker(dispatchId: string): Promise<boolean>;
  releaseWorker(dispatchId: string): Promise<boolean>;
  hideScratchFolders?(paths: readonly string[], onError: (error: unknown) => void): Promise<void>;
  removeWorktree?(selector: string, options: { force: boolean; deleteBranch: boolean }): Promise<unknown>;
}

function worker(row: OrcaRecord, expected?: string): ObservedWorker | undefined {
  const dispatchId = string(row.dispatchId);
  if (!dispatchId || (expected && dispatchId !== expected)) return undefined;
  const terminalState = string(row.terminalState);
  const dispatchState = string(row.state);
  const state = row.liveness === 'live' ? 'live' : row.liveness === 'exited' || terminalState === 'released' ? 'exited' : 'unknown';
  const handedOnTo = successor(row);
  const runId = string(row.runId);
  const followUpOf = string(row.followUpOf);
  return { dispatchId, state, ...(terminalState ? { terminalState } : {}), ...(handedOnTo ? { handedOnTo } : {}),
    ...(dispatchState ? { dispatchState } : {}),
    ...(runId ? { runId } : {}), ...(followUpOf ? { followUpOf } : {}) };
}

export class OrcaReconcileClient implements ReconcileOrca {
  private readonly runner: NonNullable<OrcaAdapterOptions['runner']>;
  private readonly adapter: OrcaAdapter;

  constructor(private readonly options: OrcaAdapterOptions = {}) {
    this.runner = options.runner ?? new ExecFileOrcaCommandRunner(options.executable);
    this.adapter = new OrcaAdapter({ ...options, runner: this.runner });
  }

  async listWorkers(): Promise<ObservedWorker[]> {
    const workers: ObservedWorker[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const result = await this.runner.run(['orchestration', 'worker-list', '--limit', '100',
        ...(this.options.environment ? ['--environment', this.options.environment] : []),
        ...(cursor ? ['--cursor', cursor] : []), '--json']);
      if (!Array.isArray(result.workers)) throw new Error('Orca worker-list did not return a worker inventory');
      for (const row of result.workers) {
        const observed = worker(record(row) ?? {});
        if (observed) workers.push(observed);
      }
      cursor = string(result.nextCursor);
      if (cursor && seen.has(cursor)) throw new Error('Orca returned a repeated worker inventory cursor');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return workers;
  }

  async inspectWorker(dispatchId: string): Promise<ObservedWorker> {
    try {
      return worker(await this.adapter.showWorker(dispatchId), dispatchId) ?? { dispatchId, state: 'unknown' };
    } catch (error) {
      if (error instanceof OrcaCommandError && error.code === 'dispatch_not_found') return { dispatchId, state: 'missing' };
      throw error;
    }
  }

  async stopWorker(dispatchId: string): Promise<boolean> {
    const reply = await this.adapter.stopWorker(dispatchId);
    if (reply.dispatchId !== dispatchId) return false;
    if (reply.state === 'stop_unknown') throw new OrcaCommandError('stop_unknown', 'Worker stop_unknown');
    if (reply.state === 'stopped' || reply.processAction === 'closed_agent_terminal') return true;
    const status = await this.inspectWorker(dispatchId);
    if (status.dispatchState === 'stop_unknown') throw new OrcaCommandError('stop_unknown', 'Worker stop_unknown');
    return status.state === 'exited' || status.state === 'missing';
  }

  async releaseWorker(dispatchId: string): Promise<boolean> {
    const reply = await this.adapter.releaseWorker(dispatchId);
    if (reply.dispatchId !== undefined && reply.dispatchId !== dispatchId) return false;
    if (reply.state === 'already_released' || reply.state === 'stop_unknown' || reply.state === 'not_found') {
      throw new OrcaCommandError(reply.state, reply.state);
    }
    return reply.state === 'released';
  }

  hideScratchFolders(paths: readonly string[], onError: (error: unknown) => void): Promise<void> {
    return this.adapter.hideScratchFolders(paths, onError);
  }

  removeWorktree(selector: string, options: { force: boolean; deleteBranch: boolean }): Promise<unknown> {
    return this.adapter.removeWorktree(selector, { force: options.force, deleteBranch: false });
  }
}
