import type { Ledger } from '../ledger/ledger.js';
import { writeTransaction } from '../ledger/transaction.js';

// Optional API / scheduler extension. Standalone v2 ledger and backup clients
// can still open databases without installing the planning subsystem.
export function migratePlanner({ db }: Ledger) {
  writeTransaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS plan_requests (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), prompt TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('auto','grill')),
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN
        ('queued','planning','needs_clarification','planned','answered','failed','cancelled')),
      round INTEGER NOT NULL DEFAULT 1 CHECK(round BETWEEN 1 AND max_rounds),
      max_rounds INTEGER NOT NULL DEFAULT 5 CHECK(max_rounds BETWEEN 1 AND 20),
      fencing_token INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_expires_at INTEGER,
      active_dispatch_id TEXT, active_environment TEXT, run_id TEXT, workspace TEXT, base_commit TEXT,
      provider TEXT, model TEXT, decision_card_id TEXT REFERENCES decision_cards(id),
      enqueued_task_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(enqueued_task_ids_json)),
      summary TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_planner ON plan_requests(project_id) WHERE status='planning';
    CREATE INDEX IF NOT EXISTS request_queue ON plan_requests(status,created_at);
    CREATE TABLE IF NOT EXISTS project_notes (
      seq INTEGER PRIMARY KEY REFERENCES events(seq), project_id TEXT NOT NULL, note TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS verified_project_note AFTER INSERT ON events
    WHEN NEW.event_type='task.completed' AND json_extract(NEW.payload_json,'$.delivery.branch')='kernel/'||NEW.task_id
    BEGIN
      INSERT INTO project_notes SELECT NEW.seq, project_id, title||' · verified · kernel/'||id||' @ '||
        coalesce(json_extract(NEW.payload_json,'$.delivery.commit'),'') FROM tasks WHERE id=NEW.task_id AND verdict='verified';
    END;
  `));
}
