import type { DatabaseSync } from 'node:sqlite';
import { LEASED_TASK_STATUSES, TASK_STATUSES } from '../state/status.js';
import { writeTransaction } from './transaction.js';

const taskStatuses = TASK_STATUSES.map((status) => `'${status}'`).join(', ');
const leasedStatuses = LEASED_TASK_STATUSES.map((status) => `'${status}'`).join(', ');

interface Migration {
  version: number;
  sql?: string;
  up?: (database: DatabaseSync) => void;
}

export const migrations: readonly Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        default_branch TEXT NOT NULL,
        verify_command TEXT NOT NULL,
        max_concurrency INTEGER NOT NULL DEFAULT 1 CHECK (max_concurrency > 0),
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT NOT NULL,
        spec_json TEXT NOT NULL CHECK (json_valid(spec_json)),
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (${taskStatuses})),
        priority INTEGER NOT NULL DEFAULT 0,
        queue_order INTEGER NOT NULL DEFAULT 0,
        defer_count INTEGER NOT NULL DEFAULT 0 CHECK (defer_count >= 0),
        rework_count INTEGER NOT NULL DEFAULT 0 CHECK (rework_count >= 0),
        max_rework INTEGER NOT NULL DEFAULT 2 CHECK (max_rework >= 0),
        lease_owner TEXT,
        lease_expires_at INTEGER,
        fencing_token INTEGER NOT NULL DEFAULT 0 CHECK (fencing_token BETWEEN 0 AND 9007199254740991),
        verdict TEXT CHECK (verdict IN ('verified', 'falsified', 'unverified')),
        verdict_evidence_json TEXT CHECK (json_valid(verdict_evidence_json)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        CHECK (
          (status IN (${leasedStatuses}) AND lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)
          OR (status NOT IN (${leasedStatuses}) AND lease_owner IS NULL AND lease_expires_at IS NULL)
        )
      ) STRICT;

      CREATE TABLE executions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        fencing_token INTEGER NOT NULL CHECK (fencing_token > 0),
        provider TEXT NOT NULL,
        model TEXT,
        dispatch_id TEXT,
        orca_run_id TEXT,
        worktree_path TEXT,
        base_commit TEXT,
        wip_commit TEXT,
        status TEXT NOT NULL,
        failure_class TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        summary_json TEXT CHECK (json_valid(summary_json))
      ) STRICT;

      CREATE TABLE decision_cards (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        task_id TEXT REFERENCES tasks(id),
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        context_md TEXT NOT NULL,
        question TEXT NOT NULL,
        options_json TEXT NOT NULL CHECK (json_valid(options_json)),
        recommended_option TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        answer_text TEXT,
        answered_at INTEGER,
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK (seq > 0),
        event_id TEXT NOT NULL UNIQUE,
        ts INTEGER NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        task_id TEXT REFERENCES tasks(id),
        fencing_token INTEGER,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
      ) STRICT;

      CREATE TABLE resource_allocations (
        id TEXT PRIMARY KEY,
        worktree_path TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL REFERENCES projects(id),
        task_id TEXT REFERENCES tasks(id),
        port_start INTEGER NOT NULL CHECK (port_start BETWEEN 1 AND 65535),
        port_end INTEGER NOT NULL CHECK (port_end BETWEEN port_start AND 65535),
        db_name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'allocated',
        allocated_at INTEGER NOT NULL,
        released_at INTEGER
      ) STRICT;

      CREATE INDEX tasks_queue ON tasks(project_id, status, priority DESC, queue_order);
      CREATE INDEX tasks_lease_expiry ON tasks(lease_expires_at, id) WHERE lease_expires_at IS NOT NULL;
      CREATE INDEX executions_task ON executions(task_id, fencing_token);
      CREATE INDEX decision_cards_project ON decision_cards(project_id, status);
      CREATE INDEX decision_cards_task ON decision_cards(task_id);
      CREATE INDEX events_task ON events(task_id, seq);
      CREATE INDEX events_entity ON events(entity_type, entity_id, seq);
      CREATE INDEX resource_allocations_project ON resource_allocations(project_id, status);
      CREATE INDEX resource_allocations_task ON resource_allocations(task_id);

      CREATE TRIGGER events_no_update BEFORE UPDATE ON events
      BEGIN
        SELECT RAISE(ABORT, 'events are append-only');
      END;

      CREATE TRIGGER events_no_delete BEFORE DELETE ON events
      BEGIN
        SELECT RAISE(ABORT, 'events are append-only');
      END;

      -- REPLACE can otherwise skip the delete trigger on a connection with recursive triggers off.
      CREATE TRIGGER events_no_replace BEFORE INSERT ON events
      WHEN EXISTS (SELECT 1 FROM events WHERE seq = NEW.seq OR event_id = NEW.event_id)
      BEGIN
        SELECT RAISE(ABORT, 'events are append-only');
      END;
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE projects ADD COLUMN contract_json TEXT CHECK (contract_json IS NULL OR json_valid(contract_json));
      ALTER TABLE projects ADD COLUMN routes_json TEXT CHECK (routes_json IS NULL OR json_valid(routes_json));
      ALTER TABLE projects ADD COLUMN pilot_since TEXT;
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS signals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        kind TEXT NOT NULL CHECK (kind IN ('follow_up', 'steer', 'cancel', 'pause', 'resume', 'reprioritize')),
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'applied', 'failed')),
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json))
      ) STRICT;

      CREATE INDEX IF NOT EXISTS signals_task ON signals(task_id, created_at, id);
      CREATE INDEX IF NOT EXISTS signals_pending ON signals(task_id, status, created_at) WHERE status = 'pending';
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE IF NOT EXISTS task_edges (
        id TEXT PRIMARY KEY,
        from_task_id TEXT NOT NULL REFERENCES tasks(id),
        to_task_id TEXT NOT NULL REFERENCES tasks(id),
        kind TEXT NOT NULL DEFAULT 'depends_on' CHECK (kind IN ('depends_on', 'soft_depends', 'loop_back')),
        join_policy TEXT NOT NULL DEFAULT 'all' CHECK (join_policy IN ('all', 'any')),
        created_at INTEGER NOT NULL,
        CHECK (from_task_id <> to_task_id),
        UNIQUE (from_task_id, to_task_id, kind)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS task_artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id),
        kind TEXT NOT NULL CHECK (kind IN ('plan', 'diff', 'test_report', 'review_verdict', 'handoff_checkpoint', 'preview_url', 'report', 'log')),
        summary TEXT NOT NULL CHECK (length(summary) <= 2048),
        uri TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS task_edges_to ON task_edges(to_task_id, kind);
      CREATE INDEX IF NOT EXISTS task_edges_from ON task_edges(from_task_id, kind);
      CREATE INDEX IF NOT EXISTS task_artifacts_task ON task_artifacts(task_id, created_at, id);
    `,
  },
  {
    version: 5,
    sql: `
      CREATE TABLE IF NOT EXISTS project_rules (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id),
        rule_text TEXT NOT NULL CHECK (length(trim(rule_text)) > 0 AND length(rule_text) <= 2000),
        source_task_id TEXT REFERENCES tasks(id),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        created_at INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS project_rules_project ON project_rules(project_id, enabled, created_at, id);
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE IF NOT EXISTS step_token_usage (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        project_id TEXT,
        run_id TEXT,
        dispatch_id TEXT,
        session_id TEXT,
        stage TEXT NOT NULL CHECK (stage IN ('planning', 'coding', 'rework', 'review', 'verify', 'failover', 'other')),
        role TEXT NOT NULL CHECK (role IN ('planner', 'backend', 'frontend', 'reviewer', 'council_chair', 'council_coder', 'council_redteam', 'other')),
        attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 0),
        provider TEXT,
        model TEXT,
        effort TEXT,
        workflow_mode TEXT,
        outcome TEXT NOT NULL DEFAULT 'unknown' CHECK (outcome IN ('succeeded', 'failed', 'rejected', 'timed_out', 'canceled', 'rate_limited', 'insufficient_balance', 'unknown')),
        exit_code INTEGER,
        duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
        model_calls INTEGER CHECK (model_calls IS NULL OR model_calls >= 0),
        tool_calls INTEGER CHECK (tool_calls IS NULL OR tool_calls >= 0),
        command_calls INTEGER CHECK (command_calls IS NULL OR command_calls >= 0),
        input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
        cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
        cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
        uncached_input_tokens INTEGER CHECK (uncached_input_tokens IS NULL OR uncached_input_tokens >= 0),
        output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
        thinking_tokens INTEGER CHECK (thinking_tokens IS NULL OR thinking_tokens >= 0),
        total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
        usage_source TEXT NOT NULL DEFAULT 'unavailable' CHECK (usage_source IN ('native_usage', 'cc_switch_session', 'unavailable')),
        dedupe_key TEXT NOT NULL UNIQUE,
        cost_usd_snapshot REAL,
        cost_cny_snapshot REAL,
        pricing_version TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        created_at INTEGER NOT NULL,
        meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json))
      ) STRICT;

      CREATE INDEX IF NOT EXISTS step_token_usage_task_started ON step_token_usage(task_id, started_at);
      CREATE INDEX IF NOT EXISTS step_token_usage_project_started ON step_token_usage(project_id, started_at);
      CREATE INDEX IF NOT EXISTS step_token_usage_stage_role_model ON step_token_usage(stage, role, model);
      CREATE INDEX IF NOT EXISTS step_token_usage_session ON step_token_usage(session_id);
      CREATE INDEX IF NOT EXISTS step_token_usage_started ON step_token_usage(started_at);
    `,
  },
  {
    version: 7,
    up(database: DatabaseSync): void {
      const columns = database.prepare('PRAGMA table_info(step_token_usage)').all().map((column) => String(column.name));
      const hasLegacyCostColumn = columns.some((name) =>
        name === 'cost_usd_snapshot' || name === 'cost_cny_snapshot' || name === 'pricing_version');
      if (!hasLegacyCostColumn) return;

      // Rebuild step_token_usage without legacy pricing/cost columns while preserving all rows, constraints, and indexes.
      database.exec(`
        CREATE TABLE step_token_usage_v7 (
          id TEXT PRIMARY KEY,
          task_id TEXT,
          project_id TEXT,
          run_id TEXT,
          dispatch_id TEXT,
          session_id TEXT,
          stage TEXT NOT NULL CHECK (stage IN ('planning', 'coding', 'rework', 'review', 'verify', 'failover', 'other')),
          role TEXT NOT NULL CHECK (role IN ('planner', 'backend', 'frontend', 'reviewer', 'council_chair', 'council_coder', 'council_redteam', 'other')),
          attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 0),
          provider TEXT,
          model TEXT,
          effort TEXT,
          workflow_mode TEXT,
          outcome TEXT NOT NULL DEFAULT 'unknown' CHECK (outcome IN ('succeeded', 'failed', 'rejected', 'timed_out', 'canceled', 'rate_limited', 'insufficient_balance', 'unknown')),
          exit_code INTEGER,
          duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
          model_calls INTEGER CHECK (model_calls IS NULL OR model_calls >= 0),
          tool_calls INTEGER CHECK (tool_calls IS NULL OR tool_calls >= 0),
          command_calls INTEGER CHECK (command_calls IS NULL OR command_calls >= 0),
          input_tokens INTEGER CHECK (input_tokens IS NULL OR input_tokens >= 0),
          cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
          cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
          uncached_input_tokens INTEGER CHECK (uncached_input_tokens IS NULL OR uncached_input_tokens >= 0),
          output_tokens INTEGER CHECK (output_tokens IS NULL OR output_tokens >= 0),
          thinking_tokens INTEGER CHECK (thinking_tokens IS NULL OR thinking_tokens >= 0),
          total_tokens INTEGER CHECK (total_tokens IS NULL OR total_tokens >= 0),
          usage_source TEXT NOT NULL DEFAULT 'unavailable' CHECK (usage_source IN ('native_usage', 'cc_switch_session', 'unavailable')),
          dedupe_key TEXT NOT NULL UNIQUE,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          created_at INTEGER NOT NULL,
          meta_json TEXT CHECK (meta_json IS NULL OR json_valid(meta_json))
        ) STRICT;

        INSERT INTO step_token_usage_v7 (
          id, task_id, project_id, run_id, dispatch_id, session_id,
          stage, role, attempt, provider, model, effort, workflow_mode,
          outcome, exit_code, duration_ms, model_calls, tool_calls, command_calls,
          input_tokens, cache_read_tokens, cache_write_tokens, uncached_input_tokens,
          output_tokens, thinking_tokens, total_tokens, usage_source, dedupe_key,
          started_at, ended_at, created_at, meta_json
        )
        SELECT
          id, task_id, project_id, run_id, dispatch_id, session_id,
          stage, role, attempt, provider, model, effort, workflow_mode,
          outcome, exit_code, duration_ms, model_calls, tool_calls, command_calls,
          input_tokens, cache_read_tokens, cache_write_tokens, uncached_input_tokens,
          output_tokens, thinking_tokens, total_tokens, usage_source, dedupe_key,
          started_at, ended_at, created_at, meta_json
        FROM step_token_usage;

        DROP TABLE step_token_usage;
        ALTER TABLE step_token_usage_v7 RENAME TO step_token_usage;

        CREATE INDEX IF NOT EXISTS step_token_usage_task_started ON step_token_usage(task_id, started_at);
        CREATE INDEX IF NOT EXISTS step_token_usage_project_started ON step_token_usage(project_id, started_at);
        CREATE INDEX IF NOT EXISTS step_token_usage_stage_role_model ON step_token_usage(stage, role, model);
        CREATE INDEX IF NOT EXISTS step_token_usage_session ON step_token_usage(session_id);
        CREATE INDEX IF NOT EXISTS step_token_usage_started ON step_token_usage(started_at);
      `);
    },
  },
  {
    version: 8,
    sql: `
      CREATE TABLE notification_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        entity_key TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('task.completed','task.failed','task.circuit_broken','decision.opened')),
        target TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'home',
        dedupe_key TEXT NOT NULL UNIQUE,
        task_id TEXT,
        project_id TEXT,
        decision_id TEXT,
        title TEXT,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','superseded','dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 6,
        next_attempt_at TEXT NOT NULL,
        claimed_at TEXT,
        last_error TEXT,
        last_error_code TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      ) STRICT;
      CREATE INDEX idx_notification_outbox_status_next ON notification_outbox(status, next_attempt_at);
      CREATE INDEX idx_notification_outbox_entity_id ON notification_outbox(entity_key, id);
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE notification_outbox RENAME TO notification_outbox_v8;
      DROP INDEX idx_notification_outbox_status_next;
      DROP INDEX idx_notification_outbox_entity_id;
      CREATE TABLE notification_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        entity_key TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('task.completed','task.failed','task.circuit_broken','decision.opened',
          'request.failed','request.answered','batch.settled','dag.interrupted','autopilot.dispatch_blocked')),
        target TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'home',
        dedupe_key TEXT NOT NULL UNIQUE,
        task_id TEXT,
        project_id TEXT,
        decision_id TEXT,
        title TEXT,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','superseded','dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 6,
        next_attempt_at TEXT NOT NULL,
        claimed_at TEXT,
        last_error TEXT,
        last_error_code TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        superseded_reason TEXT
      ) STRICT;
      CREATE INDEX idx_notification_outbox_status_next ON notification_outbox(status, next_attempt_at);
      CREATE INDEX idx_notification_outbox_entity_id ON notification_outbox(entity_key, id);
      INSERT INTO notification_outbox SELECT *, NULL FROM notification_outbox_v8;
      UPDATE sqlite_sequence SET seq = max(seq, (SELECT seq FROM sqlite_sequence WHERE name='notification_outbox_v8'))
        WHERE name='notification_outbox' AND EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='notification_outbox_v8');
      DROP TABLE notification_outbox_v8;
    `,
  },
  {
    version: 10,
    sql: `
      CREATE TABLE IF NOT EXISTS intake_threads (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, project_id TEXT,
        lane TEXT NOT NULL CHECK(lane IN ('instant','readonly_fast','micro_code','guarded')),
        status TEXT NOT NULL CHECK(status IN ('received','triaging','running','done','failed')),
        raw_text TEXT NOT NULL, attachments_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(attachments_json)),
        linked_task_id TEXT, summary_md TEXT, error_text TEXT, source TEXT NOT NULL DEFAULT 'workbench',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS intake_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL REFERENCES intake_threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user','assistant','system')), content TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(attachments_json)),
        source TEXT NOT NULL DEFAULT 'workbench', created_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS intake_updated ON intake_threads(updated_at DESC);
      CREATE INDEX IF NOT EXISTS intake_link ON intake_threads(linked_task_id);
      CREATE INDEX IF NOT EXISTS intake_history ON intake_messages(thread_id,id);
      CREATE INDEX IF NOT EXISTS intake_received ON intake_threads(source,updated_at DESC) WHERE status='received';
    `,
  },
] as const;

export function migrate(database: DatabaseSync): void {
  writeTransaction(database, () => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      ) STRICT;
    `);
    const checkVersion = database.prepare('SELECT 1 FROM schema_migrations WHERE version = ?');
    const recordVersion = database.prepare('INSERT INTO schema_migrations VALUES (?, ?)');
    for (const migration of migrations) {
      if (checkVersion.get(migration.version)) continue;
      if (migration.up) migration.up(database);
      else if (migration.sql) database.exec(migration.sql);
      recordVersion.run(migration.version, Date.now());
    }
    // Additive extensions to the v2 schema. Detect each independently for upgrades
    // from existing v2 databases and keep DDL inside the migration write lock.
    for (const table of ['projects', 'executions']) {
      const columns = database.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
      if (!columns.includes('execution_environment')) {
        database.exec(`ALTER TABLE ${table} ADD COLUMN execution_environment TEXT NOT NULL DEFAULT 'wsl-local'
          CHECK(length(trim(execution_environment)) > 0)`);
      }
      if (table === 'projects' && !columns.includes('orca_repo')) database.exec('ALTER TABLE projects ADD COLUMN orca_repo TEXT');
      // Persistent autopilot switch: the effective autopilot list is KERNEL_AUTOPILOT_PROJECTS united with rows where this is 1.
      if (table === 'projects' && !columns.includes('autopilot_enabled')) {
        database.exec('ALTER TABLE projects ADD COLUMN autopilot_enabled INTEGER NOT NULL DEFAULT 0 CHECK (autopilot_enabled IN (0, 1))');
      }
    }
    const taskColumns = database.prepare('PRAGMA table_info(tasks)').all().map((column) => column.name);
    if (!taskColumns.length) return;
    database.exec('CREATE INDEX IF NOT EXISTS digest_tasks ON tasks(status,updated_at DESC)');
    if (!taskColumns.includes('fanout_parent_id')) {
      database.exec('ALTER TABLE tasks ADD COLUMN fanout_parent_id TEXT REFERENCES tasks(id)');
    }
    if (!taskColumns.includes('fanout_depth')) {
      database.exec(`ALTER TABLE tasks ADD COLUMN fanout_depth INTEGER NOT NULL DEFAULT 0
        CHECK ((fanout_depth = 0 AND fanout_parent_id IS NULL) OR (fanout_depth = 1 AND fanout_parent_id IS NOT NULL))`);
    }
    database.exec('CREATE INDEX IF NOT EXISTS tasks_fanout_parent ON tasks(fanout_parent_id)');
  });
}
