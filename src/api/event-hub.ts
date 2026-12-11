import { createHash } from 'node:crypto';
import type { EventInput, LedgerEvent } from '../ledger/events.js';
import { Ledger } from '../ledger/ledger.js';

const completionTypes = ['merge.completed', 'task.completed', 'decision.opened', 'circuit.tripped'];

export interface CompletionReceiver {
  id: string;
  deliver(event: LedgerEvent, context: { idempotencyKey: string; attempt: number; signal: AbortSignal }): Promise<void>;
  eventTypes?: readonly string[];
  afterSeq?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
}

export interface CompletionEventHubOptions {
  pollIntervalMs?: number;
  receivers?: readonly CompletionReceiver[];
  onError?: (error: unknown) => void;
}

type Subscriber = { cursor: number; blocked: boolean; send: (event: LedgerEvent) => boolean; onError: () => void };

/** A shared daemon ledger wakes the event tail once the synchronous write stack exits. */
export class ObservableLedger extends Ledger {
  private readonly appendListeners = new Set<() => void>();

  onAppend(listener: () => void): () => void {
    this.appendListeners.add(listener);
    return () => { this.appendListeners.delete(listener); };
  }

  override appendEvent(input: EventInput): LedgerEvent {
    const event = super.appendEvent(input);
    for (const listener of this.appendListeners) queueMicrotask(listener);
    return event;
  }
}

export class CompletionEventHub {
  private readonly clients = new Set<Subscriber>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly receivers: readonly CompletionReceiver[];
  private readonly timer: NodeJS.Timeout;
  private readonly unsubscribe: (() => void) | undefined;
  private scheduled = false;
  private closed = false;

  constructor(private readonly ledger: Ledger, private readonly options: CompletionEventHubOptions = {}) {
    const interval = options.pollIntervalMs ?? 50;
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > 2_147_483_647) throw new RangeError('Invalid event polling interval');
    this.receivers = (options.receivers ?? []).map((receiver) => ({ ...receiver }));
    const ids = new Set<string>();
    for (const receiver of this.receivers) {
      if (!receiver.id.trim() || ids.has(receiver.id)) throw new TypeError('Callback receiver IDs must be unique and non-empty');
      const { maxAttempts = 5, retryDelayMs = 250, timeoutMs = 5000, afterSeq = 0 } = receiver;
      if (![maxAttempts, retryDelayMs, timeoutMs, afterSeq].every(Number.isSafeInteger) || maxAttempts < 1
        || retryDelayMs < 1 || timeoutMs < 1 || timeoutMs > 2_147_483_647 || afterSeq < 0) throw new RangeError('Invalid callback receiver limits');
      ids.add(receiver.id);
    }
    if (ledger instanceof ObservableLedger) this.unsubscribe = ledger.onAppend(() => this.notify());
    this.timer = setInterval(() => this.notify(), interval);
    this.timer.unref();
    this.notify();
  }

  latestSeq(): number {
    return Number(this.ledger.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get()?.seq);
  }

  subscribe(afterSeq: number, send: (event: LedgerEvent) => boolean, onError: () => void): { resume: () => void; close: () => void } {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new RangeError('Invalid event cursor');
    const client = { cursor: afterSeq, blocked: false, send, onError };
    this.clients.add(client);
    this.notify();
    return { resume: () => { client.blocked = false; this.notify(); }, close: () => { this.clients.delete(client); } };
  }

  notify(): void {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      if (this.closed) return;
      for (const client of this.clients) {
        if (client.blocked) continue;
        try {
          const batch = this.ledger.queryEvents({ afterSeq: client.cursor, limit: 128 });
          for (const event of batch) {
            const ready = client.send(event);
            client.cursor = event.seq;
            if (!ready) { client.blocked = true; break; }
          }
          if (!client.blocked && batch.length === 128) this.notify();
        } catch (error) {
          this.clients.delete(client);
          client.onError();
          this.options.onError?.(error);
        }
      }
      for (const receiver of this.receivers) {
        if (this.pending.has(receiver.id)) continue;
        const operation = this.deliverOne(receiver).catch((error: unknown) => this.options.onError?.(error))
          .finally(() => { this.pending.delete(receiver.id); });
        this.pending.set(receiver.id, operation);
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    this.unsubscribe?.();
    this.clients.clear();
    await Promise.all(this.pending.values());
  }

  private async deliverOne(receiver: CompletionReceiver): Promise<void> {
    const previous = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.sourceSeq') AS sourceSeq
      FROM events WHERE entity_type='callback' AND entity_id=? AND event_type IN ('notification.delivered','notification.delivery_abandoned')
      ORDER BY seq DESC LIMIT 1`).get(receiver.id);
    const after = Math.max(receiver.afterSeq ?? 0, Number(previous?.sourceSeq ?? 0));
    const types = receiver.eventTypes ?? completionTypes;
    if (!types.length) return;
    const row = this.ledger.db.prepare(`SELECT seq FROM events WHERE seq>? AND event_type IN (${types.map(() => '?').join(',')}) ORDER BY seq LIMIT 1`)
      .get(after, ...types);
    if (!row) return;
    const sourceSeq = Number(row.seq);
    const event = this.ledger.queryEvents({ afterSeq: sourceSeq - 1, limit: 1 })[0];
    if (!event) return;
    const last = this.ledger.db.prepare(`SELECT json_extract(payload_json,'$.attempt') AS attempt,
      json_extract(payload_json,'$.nextAttemptAt') AS nextAttemptAt FROM events WHERE entity_type='callback' AND entity_id=?
      AND event_type='notification.delivery_failed' AND json_extract(payload_json,'$.sourceSeq')=? ORDER BY seq DESC LIMIT 1`)
      .get(receiver.id, sourceSeq);
    if (Number(last?.nextAttemptAt ?? 0) > Date.now()) return;
    const attempt = Number(last?.attempt ?? 0) + 1;
    const idempotencyKey = createHash('sha256').update(JSON.stringify([receiver.id, event.eventId])).digest('hex');
    const payload = { sourceSeq, sourceEventId: event.eventId, attempt, idempotencyKey };
    const abort = new AbortController();
    let timeout: NodeJS.Timeout | undefined;
    const expiry = new Promise<never>((_, reject) => {
      timeout = setTimeout(() => { abort.abort(); reject(new Error('Callback timed out')); }, receiver.timeoutMs ?? 5000);
    });
    try {
      await Promise.race([Promise.resolve().then(() => receiver.deliver(event, { idempotencyKey, attempt, signal: abort.signal })), expiry]);
      this.ledger.appendEvent({ entityType: 'callback', entityId: receiver.id, taskId: event.taskId,
        eventType: 'notification.delivered', payload });
    } catch (error) {
      const abandoned = attempt >= (receiver.maxAttempts ?? 5);
      this.ledger.appendEvent({ entityType: 'callback', entityId: receiver.id, taskId: event.taskId,
        eventType: abandoned ? 'notification.delivery_abandoned' : 'notification.delivery_failed',
        payload: { ...payload, error: error instanceof Error ? error.message.slice(0, 1000) : 'Callback failed',
          nextAttemptAt: abandoned ? null : Date.now() + Math.min(60_000, (receiver.retryDelayMs ?? 250) * 2 ** (attempt - 1)) } });
    } finally { clearTimeout(timeout); }
  }
}
