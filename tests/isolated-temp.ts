import { mkdtempSync, rmSync } from 'node:fs';
import { join, win32 } from 'node:path';
import type { TestContext } from 'node:test';

export function isolateSystemTemp(t: TestContext): void {
  const directory = mkdtempSync(join(process.cwd(), '.test-tmp-system-'));
  const keys = ['TMPDIR', 'TEMP', 'TMP'] as const;
  const previous = keys.map(key => process.env[key]);
  for (const key of keys) process.env[key] = directory;
  t.after(() => {
    for (const [index, key] of keys.entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(process.platform === 'win32' ? win32.toNamespacedPath(directory) : directory, { recursive: true, force: true });
  });
}
