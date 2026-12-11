import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface EventInput {
  eventId?: string;
  ts?: number;
  entityType: string;
  entityId: string;
  taskId?: string | null;
  fencingToken?: number | null;
  eventType: string;
  payload?: JsonValue;
}

export interface LedgerEvent {
  seq: number;
  eventId: string;
  ts: number;
  entityType: string;
  entityId: string;
  taskId: string | null;
  fencingToken: number | null;
  eventType: string;
  payload: JsonValue;
}

export interface EventQuery {
  afterSeq?: number;
  limit?: number;
  taskId?: string;
}

type EventRow = Omit<LedgerEvent, 'payload'> & { payloadJson: string };

export function appendEvent(database: DatabaseSync, input: EventInput): LedgerEvent {
  const event = {
    eventId: input.eventId ?? randomUUID(),
    ts: input.ts ?? Date.now(),
    entityType: input.entityType,
    entityId: input.entityId,
    taskId: input.taskId ?? null,
    fencingToken: input.fencingToken ?? null,
    eventType: input.eventType,
    payload: input.payload ?? null,
  };
  const payloadJson = JSON.stringify(event.payload);
  const { lastInsertRowid } = database.prepare(`
    INSERT INTO events (event_id, ts, entity_type, entity_id, task_id, fencing_token, event_type, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(event.eventId, event.ts, event.entityType, event.entityId, event.taskId,
    event.fencingToken, event.eventType, payloadJson);
  return { seq: Number(lastInsertRowid), ...event, payload: JSON.parse(payloadJson) as JsonValue };
}

export function queryEvents(database: DatabaseSync, query: EventQuery = {}): LedgerEvent[] {
  const { afterSeq = 0, limit = 1000, taskId } = query;
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('Event cursor must be a non-negative integer and limit a positive integer');
  }
  const taskFilter = taskId === undefined ? '' : 'AND task_id = ?';
  const params: SQLInputValue[] = taskId === undefined ? [afterSeq, limit] : [afterSeq, taskId, limit];
  const rows = database.prepare(`
    SELECT seq, event_id AS eventId, ts, entity_type AS entityType, entity_id AS entityId,
      task_id AS taskId, fencing_token AS fencingToken, event_type AS eventType, payload_json AS payloadJson
    FROM events WHERE seq > ? ${taskFilter} ORDER BY seq LIMIT ?
  `).all(...params) as EventRow[];
  return rows.map(({ payloadJson, ...event }) => ({ ...event, payload: JSON.parse(payloadJson) as JsonValue }));
}
