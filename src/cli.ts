import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ObservableLedger } from './api/event-hub.js';
import { createKernelApiServer } from './api/server.js';
import { OrcaReconcileClient } from './reconcile/orca.js';
import { Reconciler } from './reconcile/reconciler.js';
import { Scheduler } from './scheduler/scheduler.js';

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value?.trim()) throw new Error(`${key} is required`);
  return value;
}

export async function startKernel(env: NodeJS.ProcessEnv = process.env) {
  const dbPath = resolve(required(env, 'KERNEL_DB_PATH'));
  const token = required(env, 'KERNEL_TOKEN');
  if (/\s/.test(token)) throw new Error('KERNEL_TOKEN must not contain whitespace');
  const port = Number(env.KERNEL_PORT ?? 8787);
  if (!/^\d+$/.test(env.KERNEL_PORT ?? '8787') || !Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid KERNEL_PORT');
  const onError = (error: unknown): void => { process.stderr.write(`Agent kernel: ${error instanceof Error ? error.message : String(error)}\n`); };
  const ledger = new ObservableLedger(dbPath);
  const scheduler = new Scheduler(ledger);
  const orca = new OrcaReconcileClient({ executable: env.KERNEL_ORCA_BIN ?? (process.platform === 'win32' ? 'orca' : 'orca-ide'),
    ...(env.KERNEL_ORCA_ENVIRONMENT ? { environment: env.KERNEL_ORCA_ENVIRONMENT } : {}) });
  const reconciler = new Reconciler(ledger, orca, { onError });
  const api = createKernelApiServer({ ledger, scheduler, token, port, host: env.KERNEL_HOST ?? '127.0.0.1', onError,
    ...(env.KERNEL_ALLOWED_HOSTS ? { allowedHosts: env.KERNEL_ALLOWED_HOSTS.split(',').map((value) => value.trim()) } : {}),
    ...(env.KERNEL_ALLOWED_ORIGINS ? { allowedOrigins: env.KERNEL_ALLOWED_ORIGINS.split(',').map((value) => value.trim()) } : {}) });
  let closed: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    closed ??= (async () => {
      try {
        const results = await Promise.allSettled([api.close(), reconciler.stop()]);
        const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
        if (errors.length) throw new AggregateError(errors, 'Agent kernel shutdown did not complete cleanly');
      } finally { ledger.close(); }
    })();
    return closed;
  };
  try {
    const address = await api.listen();
    void reconciler.start().catch(onError);
    return { address, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function main(): Promise<void> {
  const daemon = await startKernel();
  const stop = () => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    void daemon.stop().catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.stdout.write(`Agent kernel listening on ${daemon.address.address}:${daemon.address.port}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
