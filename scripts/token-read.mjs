import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';

const hash = s => createHash('sha256').update(s).digest('hex');
const root = realpathSync(process.cwd());
const requireValid = ok => { if (!ok) throw Error('invalid'); };
const limit = 2 ** 21;

// The authority is the caller's cwd, never a root supplied by the request.
function source(file) {
  requireValid(typeof file === 'string' && file.length <= 240 &&
    !/(?:^|[/\\])(?:credentials?|secrets?|private|auth|passwords?|id_rsa|keys?)(?:[./\\_-]|$)/i.test(file));
  let path = root;
  for (const part of file.split(/[/\\]/)) {
    requireValid(/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(part) && !/[. ]$/.test(part) &&
      !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part));
    path = join(path, part);
    requireValid(!lstatSync(path).isSymbolicLink());
  }
  const rel = relative(root, realpathSync(path));
  const st = lstatSync(path);
  requireValid(!isAbsolute(rel) && !rel.startsWith('..' + sep) && st.isFile() &&
    st.nlink === 1 && st.size <= limit && /\.(?:[cm]?[jt]sx?|md|txt|css|html|py|go|rs|java|ps1|json)$/i.test(file));
  const data = readFileSync(path);
  requireValid(!data.includes(0) && data.length <= limit);
  const text = new TextDecoder('utf8', { fatal: true }).decode(data);
  requireValid(!/(?:-----BEGIN .*PRIVATE KEY|bearer\s+[\w.-]+|(?:password|api[_-]?key|secret|access[_-]?token|authorization)["']?\s*[:=]|sk-[\w-]{16,}|gh[pousr]_\w{16,})/i.test(text));
  return { lines: text.split(/\r?\n/), digest: hash(data), rel };
}

// Compare two explicitly authorized snapshots without running repository filters.
function delta(before, after) {
  let prefix = 0, suffix = 0;
  const shared = Math.min(before.lines.length, after.lines.length);
  while (prefix < shared && before.lines[prefix] === after.lines[prefix]) prefix++;
  while (suffix < shared - prefix && before.lines.at(-suffix - 1) === after.lines.at(-suffix - 1)) suffix++;
  return { base: before.digest.slice(0, 12), head: after.digest.slice(0, 12),
    from: prefix + 1, oldSpan: before.lines.length - prefix - suffix, newSpan: after.lines.length - prefix - suffix };
}

function batch({ task, requests, budget = 3000, force = false, reset = false }) {
  requireValid(typeof task === 'string' && /^[\w.-]{1,128}$/.test(task) && Array.isArray(requests) &&
    requests.length > 0 && requests.length <= 32 && Number.isInteger(budget) && budget >= 1 && budget <= 32000);
  const dir = join(homedir(), '.agent-kernel-reads');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  requireValid(!lstatSync(dir).isSymbolicLink());
  const scope = hash(JSON.stringify([root, task]));
  const path = join(dir, scope);
  let cache = 'reset', files = {};
  if (!reset) {
    try {
      const st = lstatSync(path);
      requireValid(st.isFile() && st.nlink === 1 && st.size <= 262144);
      const old = JSON.parse(readFileSync(path, 'utf8'));
      requireValid(old.v === 1 && hash(JSON.stringify(old.files)) === old.check);
      files = old.files;
      cache = 'hit';
    } catch (e) { cache = e.code === 'ENOENT' ? 'cold' : 'invalid'; }
  }
  const opened = new Map();
  const open = file => {
    if (!opened.has(file)) {
      requireValid(opened.size < 32);
      opened.set(file, source(file));
    }
    return opened.get(file);
  };
  let left = budget;
  const results = requests.map(q => {
    try {
      const { file, start = 1, find } = q;
      if (q.against !== undefined) return { diff: delta(open(q.against), open(file)) };
      const { lines, rel, digest } = open(file);
      const end = q.end ?? lines.length;
      requireValid(Number.isInteger(start) && Number.isInteger(end) && start >= 1 && start <= end &&
        start <= lines.length && (find === undefined || (typeof find === 'string' && find.length && find.length <= 256)));
      const key = hash(rel);
      const old = files[key];
      const changed = old && old.digest !== digest;
      const entry = files[key] = !old || changed ? { digest, seen: {} } : old;
      const rows = [];
      let skipped = 0, matches = 0, next, different = 0;
      for (let n = start; n <= Math.min(end, lines.length); n++) {
        const line = lines[n - 1];
        if (find && !line.includes(find)) continue;
        matches++;
        if (!force && !q.force && entry.seen[n]) { skipped++; continue; }
        const row = n + ':' + line;
        if (row.length + 1 > left) { next ??= n; continue; }
        left -= row.length + 1;
        rows.push(row);
        entry.seen[n] = hash(line);
      }
      if (changed) for (const [n, h] of Object.entries(old.seen))
        if (n > lines.length || hash(lines[n - 1]) !== h) different++;
      return { state: !old ? 'new' : changed ? 'changed' : 'same', sha: digest.slice(0, 12),
        ...(changed && { previous: old.digest.slice(0, 12), changedOrRemovedSeenLines: different }),
        lines: lines.length, matches, skipped, rows, next, clipped: end > lines.length || next !== undefined };
    } catch { return { error: 'unavailable-or-denied' }; }
  });
  let saved = true;
  try {
    const payload = JSON.stringify({ v: 1, files, check: hash(JSON.stringify(files)) });
    requireValid(payload.length <= 262144);
    const tmp = path + '.' + process.pid;
    writeFileSync(tmp, payload, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch { saved = false; }
  return { scope: scope.slice(0, 12), cache, saved, used: budget - left, results };
}

try {
  const input = readFileSync(0, 'utf8');
  requireValid(input.length <= 65536);
  const out = batch(JSON.parse(input));
  console.log(JSON.stringify(out));
  if (out.results.some(r => r.error)) process.exitCode = 1;
} catch { console.error('invalid batch or unavailable workspace'); process.exitCode = 2; }
