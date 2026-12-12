import type { Ledger } from '../ledger/ledger.js';
import type { AcceptanceContract, CommandEvidence, TestIdentity } from './contract.js';
import { testKey } from './vitest-baseline.js';

export function projectContract(ledger: Ledger, projectId: string): AcceptanceContract | undefined {
  const row = ledger.db.prepare('SELECT contract_json FROM projects WHERE id=?').get(projectId);
  return typeof row?.contract_json === 'string' ? JSON.parse(row.contract_json) as AcceptanceContract : undefined;
}

/** The caller holds the transaction that accepts the verified branch head. */
export function shrinkProjectBaseline(
  ledger: Ledger, projectId: string, commit: string, contract: AcceptanceContract, evidence: readonly Pick<CommandEvidence, 'testRun'>[],
  retireOnly?: TestIdentity,
): void {
  const removed: { command: number; file: string; title: string }[] = [];
  const retainedPassing: typeof removed = [];
  const retireKey = retireOnly ? testKey(retireOnly) : undefined;
  const commands = contract.commands.map((command, index) => {
    const run = evidence[index]?.testRun;
    const known = command.knownVitestFailures ?? command.nodeTestBaseline?.failures;
    if (!known || !run?.passed) return command;
    const observed = new Set(run.failures.map(testKey));
    if (run.failures.some((failure) => !known.some((test) => testKey(failure) === testKey(test)))) {
      throw new Error('The acceptance report contains a failure outside the current baseline');
    }
    const failures = known.filter((failure) => {
      if (observed.has(testKey(failure))) return true;
      if (retireKey !== undefined && testKey(failure) !== retireKey) {
        retainedPassing.push({ command: index, ...failure });
        return true;
      }
      removed.push({ command: index, ...failure });
      return false;
    });
    return command.nodeTestBaseline
      ? { ...command, nodeTestBaseline: { ...command.nodeTestBaseline, failures } }
      : { ...command, knownVitestFailures: failures };
  });
  if (retireKey !== undefined && removed.length !== 1) {
    throw new Error('The requested retirement must match exactly one known failure that passed');
  }
  if (!removed.length) return;
  ledger.db.prepare('UPDATE projects SET contract_json=?, updated_at=? WHERE id=?')
    .run(JSON.stringify({ ...contract, commands }), Date.now(), projectId);
  ledger.appendEvent({ entityType: 'project', entityId: projectId, eventType: 'project.test_baseline_shrunk',
    payload: { commit, removed, ...(retireOnly ? { retainedPassing } : {}) } });
}
