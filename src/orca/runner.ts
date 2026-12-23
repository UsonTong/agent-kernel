import { execFile } from 'node:child_process';

export type OrcaRecord = Record<string, unknown>;

export interface OrcaCommandOptions {
  timeoutMs?: number;
}

/** Runs one command and returns the result from a successful Orca JSON envelope. */
export interface OrcaCommandRunner {
  run(args: readonly string[], options?: OrcaCommandOptions): Promise<OrcaRecord>;
}

export interface OrcaCommandFailure {
  exitCode?: number;
  timedOut?: boolean;
  response?: OrcaRecord;
  cause?: unknown;
}

export class OrcaCommandError extends Error {
  constructor(readonly code: string, message: string, readonly failure: OrcaCommandFailure = {}) {
    super(message, { cause: failure.cause });
    this.name = 'OrcaCommandError';
  }
}

export function isStopUnknown(error: unknown): boolean {
  return error instanceof Error && /\bcannot stop from stop_unknown\b/i.test(error.message);
}

export class OrcaUnavailableError extends OrcaCommandError {
  constructor(message: string, failure?: OrcaCommandFailure) {
    super('orca_unavailable', message, failure);
    this.name = 'OrcaUnavailableError';
  }
}

export class OrcaVersionMismatchError extends OrcaCommandError {
  constructor(readonly expectedVersion: string, readonly actualVersion: string | null) {
    super('orca_version_mismatch', `Expected Orca ${expectedVersion}, received ${actualVersion ?? 'no version'}`);
    this.name = 'OrcaVersionMismatchError';
  }
}

export class OrcaWorkerBlockedError extends OrcaCommandError {
  constructor(readonly dispatchId: string | undefined, readonly blockedReason: string, readonly screen: string | undefined) {
    super('orca_worker_blocked', `Orca worker ${dispatchId ?? 'start'} requires interaction (${blockedReason})`);
    this.name = 'OrcaWorkerBlockedError';
  }
}

export class OrcaStartOutcomeUnknownError extends OrcaCommandError {
  constructor(readonly taskId: string, readonly requestId: string | undefined, readonly runId: string | undefined,
    readonly dispatchId: string | undefined, cause: unknown) {
    super('outcome_unknown', `Could not establish the outcome of the Orca start for task ${taskId}`, { cause });
    this.name = 'OrcaStartOutcomeUnknownError';
  }
}

export function record(value: unknown): OrcaRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as OrcaRecord : undefined;
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseEnvelope(stdout: string): OrcaRecord | undefined {
  const start = stdout.indexOf('{');
  if (start < 0) return undefined;
  // Find the end of the JSON object even when messages precede or follow it on stdout.
  let depth = 0;
  let quoted = false;
  for (let index = start; index < stdout.length; index += 1) {
    const character = stdout[index];
    if (quoted) {
      if (character === '\\') index += 1;
      else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
    } else if (character === '{') {
      depth += 1;
    } else if (character === '}' && --depth === 0) {
      try {
        return record(JSON.parse(stdout.slice(start, index + 1)));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export class ExecFileOrcaCommandRunner implements OrcaCommandRunner {
  constructor(private readonly executable = 'orca', private readonly timeoutMs = 30_000) {}

  run(args: readonly string[], options: OrcaCommandOptions = {}): Promise<OrcaRecord> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('ORCA_')));
    return new Promise((resolve, reject) => {
      execFile(this.executable, [...args], {
        env, windowsHide: true, timeout: options.timeoutMs ?? this.timeoutMs, maxBuffer: 8 * 1024 * 1024,
      }, (error, stdout, stderr) => {
        const response = parseEnvelope(stdout) ?? (error ? parseEnvelope(stderr) : undefined);
        const result = record(response?.result);
        if (!error && response?.ok === true && result) {
          resolve(result);
          return;
        }

        const details = record(response?.error);
        const timedOut = error?.killed === true;
        const failure: OrcaCommandFailure = {
          timedOut, cause: error,
          ...(typeof error?.code === 'number' ? { exitCode: error.code } : {}),
          ...(response ? { response } : {}),
        };
        if (error?.code === 'ENOENT' || error?.code === 'EACCES' || string(details?.code) === 'runtime_unavailable') {
          reject(new OrcaUnavailableError(string(details?.message) ?? `Orca is unavailable (${error?.code ?? 'runtime'})`, failure));
          return;
        }
        const plainError = error && !timedOut && !response ? stderr.trim() || stdout.trim() : '';
        const validation = /^error: invalid_argument: (.+)$/im.exec(plainError)?.[1];
        const unsupportedEffort = /^(?:error:\s*)?((?:agent .+ model .+|model.*) does not support effort .+)$/im.exec(plainError)?.[1];
        const code = string(details?.code) ?? (validation ? 'invalid_argument' : timedOut ? 'command_timeout' : error ? 'command_failed' : 'invalid_response');
        reject(new OrcaCommandError(code, string(details?.message) ?? validation ?? unsupportedEffort
          ?? `Orca ${args.slice(0, 2).join(' ')} failed (${code})`, failure));
      });
    });
  }
}
