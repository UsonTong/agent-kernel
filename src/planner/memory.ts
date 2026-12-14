import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';

type Doc = 'PROFILE' | 'STATE' | 'DECISIONS';

function directory(root: string, id: string, create = false) {
  if (!/^[a-zA-Z0-9][\w.-]{0,199}$/.test(id) || id.endsWith('.')) throw new Error('Invalid project directory');
  const path = join(root, id);
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw new Error('Expected project directory');
  return path;
}

function readDoc(path: string, doc: Doc) {
  const file = join(path, doc + '.md');
  if (!lstatSync(file).isFile()) throw new Error('Invalid project document');
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    return { text: readFileSync(fd, 'utf8'), updatedAt: Math.floor(fstatSync(fd).mtimeMs) };
  } finally { closeSync(fd); }
}

export function writeDoc(root: string, id: string, doc: Doc, text: string) {
  if (!['PROFILE','STATE','DECISIONS'].includes(doc)) throw new Error('Invalid document');
  const path = directory(root, id, true);
  const tmp = join(path, randomUUID() + '.tmp');
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, join(path, doc + '.md'));
  } finally { rmSync(tmp, { force: true }); }
}

export function readMemory(root: string, projectId: string) {
  const path = directory(root, projectId);
  const profile = readDoc(path, 'PROFILE');
  const state = readDoc(path, 'STATE');
  const decisions = readDoc(path, 'DECISIONS');
  return { projectId, profile: profile.text, state: state.text, decisions: decisions.text,
    updatedAt: Math.max(profile.updatedAt, state.updatedAt, decisions.updatedAt),
    timestamps: { profile: profile.updatedAt, state: state.updatedAt, decisions: decisions.updatedAt } };
}

// Claim under the ledger write lock to serialize appenders. A crash after rename
// but before COMMIT replays the same event ID without duplicating its line.
export function flushMemory(ledger: Ledger, projectId?: string) {
  const { db, docsDir } = ledger;
  const pending = db.prepare(`SELECT project_id FROM project_notes WHERE (? IS NULL OR project_id=?) GROUP BY project_id`)
    .all(projectId ?? null, projectId ?? null);
  const errors: unknown[] = [];
  for (const project of pending) {
    const id = String(project.project_id);
    try {
      writeTransaction(db, () => {
        const notes = db.prepare(`SELECT e.event_id,e.ts,e.event_type,n.note FROM project_notes n
          JOIN events e ON e.seq=n.seq WHERE n.project_id=? ORDER BY e.seq`).all(id);
        for (const row of notes) {
          const doc = row.event_type === 'request.clarification_answered' ? 'DECISIONS' : 'STATE';
          const current = readDoc(directory(docsDir, id), doc).text;
          const tag = '<!-- kernel:' + row.event_id + ' -->';
          if (current.includes(tag)) continue;
          const line = String(row.note).replace(/\s+/g, ' ').trim();
          writeDoc(docsDir, id, doc, current.trimEnd() + '\n- ' + new Date(Number(row.ts)).toISOString() + ' ' + line + ' ' + tag + '\n');
        }
        db.prepare('DELETE FROM project_notes WHERE project_id=?').run(id);
      });
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Project memory update pending');
}
