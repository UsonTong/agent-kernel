import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
const defaultDb = join(localAppData, 'agent-kernel', 'ledger.sqlite');

const { values } = parseArgs({ options: {
  db: { type: 'string', default: defaultDb }, 'dry-run': { type: 'boolean' }, output: { type: 'string' },
} });
if (!values.db || Boolean(values['dry-run']) === Boolean(values.output)) {
  throw new Error('Usage: node scripts/optimize-v1-contracts.mjs [--db <ledger>] (--dry-run | --output <existing-directory>)');
}

const projects = ['aigc-canvas-studio', 'aidou-ev-platform'];
const TARGET_CONCURRENCY = 24;
const PRESERVED_CONCURRENCY = { 'proj-e2e-sandbox': 2 };
const director = 'apps/director-desk/';
const workspace = ['apps/web/', 'apps/hono-api/', 'apps/agents-cli/', director];
const apiRunner = {
  pattern: 'apps/api/test/*.test.ts', cwd: 'apps/api', file: 'pnpm',
  args: ['exec', 'vitest', 'run', '{files}'], timeoutMs: 180_000,
};

function optimize(id, contract) {
  const changes = [];
  if (id === 'aigc-canvas-studio') {
    const scoped = [
      ['workspace pnpm install', (file, args) => file === 'pnpm' && args.join(' ') === 'install --frozen-lockfile --ignore-scripts', workspace],
      ['Director Desk npm ci', (_, args) => args.some((arg, i) => arg === '--prefix'
        && args[i + 1] === 'apps/director-desk' && args[i + 2] === 'ci'), [director]],
      ['workspace build with Director Desk prebuild', (_, args) => args.slice(-3).join(' ') === 'pnpm run build', [director]],
      ['web Vitest suite', (file, args) => file === 'pnpm' && args[0] === 'run' && args[1] === 'test:web', ['apps/web/']],
    ];
    for (const [label, match, paths] of scoped) {
      const found = contract.commands.filter(({ file, args = [] }) => match(file, args));
      if (found.length !== 1) throw new Error(`${id}: expected exactly one command for ${label}, found ${found.length}`);
      const [command] = found;
      if (JSON.stringify(command.whenPaths) !== JSON.stringify(paths)) {
        command.whenPaths = paths;
        changes.push(`${label}: whenPaths = ${paths.join(', ')}`);
      }
    }
  } else if (!contract.newTestRunners?.some(({ pattern }) => pattern === apiRunner.pattern)) {
    contract.newTestRunners = [...(contract.newTestRunners ?? []), apiRunner];
    changes.push(`Vitest newTestRunner for ${apiRunner.pattern}`);
  }
  return changes;
}

const db = new DatabaseSync(values.db, { readOnly: true });
let patches;
let concurrencyPlan;
try {
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA query_only = ON; BEGIN');
  const query = db.prepare('SELECT contract_json, verify_command FROM projects WHERE id=?');
  patches = projects.map(id => {
    const row = query.get(id);
    if (!row?.contract_json) throw new Error(`Missing project contract for ${id}`);
    const contract = JSON.parse(row.contract_json);
    const changes = optimize(id, contract);
    return { id, changes, payload: {
      contract, verifyCommand: row.verify_command, reason: 'ADR-07 scoped acceptance and new API test coverage',
    } };
  });
  const allProjects = db.prepare('SELECT id, max_concurrency AS maxConcurrency, status FROM projects ORDER BY id').all();
  concurrencyPlan = allProjects
    .filter(row => row.status === 'active')
    .map(row => {
      const current = Number(row.maxConcurrency);
      const preserved = PRESERVED_CONCURRENCY[row.id];
      const target = preserved ?? TARGET_CONCURRENCY;
      return {
        id: row.id,
        current,
        target,
        preserved: preserved !== undefined,
        changed: current !== target,
      };
    });
  db.exec('COMMIT');
} finally {
  db.close();
}

function writeOnce(path, json) {
  try {
    writeFileSync(path, json, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST' || readFileSync(path, 'utf8') !== json) throw error;
  }
}

for (const { id, changes, payload } of patches) {
  console.log(`${id}: ${changes.length ? changes.join('; ') : 'already optimized'}`);
  if (values.output && changes.length) {
    writeOnce(resolve(values.output, `${id}.contract.json`), JSON.stringify(payload, null, 2) + '\n');
  }
}

const toUpgrade = concurrencyPlan.filter(item => item.changed && !item.preserved);
const kept = concurrencyPlan.filter(item => item.preserved);
console.log(`concurrency plan (read-only preview): ${toUpgrade.length} project(s) -> ${TARGET_CONCURRENCY}`
  + (toUpgrade.length ? ` [${toUpgrade.map(item => `${item.id}:${item.current}->${item.target}`).join(', ')}]` : '')
  + (kept.length ? `; preserved [${kept.map(item => `${item.id}=${item.current}`).join(', ')}]` : ''));
if (values.output && toUpgrade.length) {
  const payload = {
    reason: 'ADR-07 raise active project and adhoc concurrency cap to 24 (14-day trial until 2027-01-06)',
    preserved: kept.map(({ id, current }) => ({ projectId: id, maxConcurrency: current })),
    updates: toUpgrade.map(({ id, current, target }) => ({
      projectId: id, previousMaxConcurrency: current, maxConcurrency: target,
      endpoint: `/api/projects/${encodeURIComponent(id)}/concurrency`,
    })),
  };
  writeOnce(resolve(values.output, 'concurrency-updates.json'), JSON.stringify(payload, null, 2) + '\n');
}
