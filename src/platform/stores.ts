import { DB, ftsQuery } from './db.js';

export type RunStatus = 'queued' | 'running' | 'ok' | 'partial' | 'ignored' | 'failed' | 'cancelled' | 'interrupted';
/** webhook = chamada sem origem informada; manual = botão "Executar" do painel; schedule = cron do Supabase. */
export type TriggerType = 'webhook' | 'schedule' | 'manual' | 'api';
export type ItemStatus = 'ok' | 'failed' | 'skipped';
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';
export type EventKind = 'log' | 'step' | 'http' | 'progress' | 'system';

const parse = <T>(s: string | null | undefined, fallback: T): T => {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const MAX_DATA_CHARS = 8000;

// ───────────────────────────── Execuções, eventos e itens ─────────────────────────────

export interface RunRow {
  id: string;
  automationId: string;
  automationVersion: string | null;
  /** Conta do painel (conta_id). */
  scope: string | null;
  trigger: TriggerType;
  status: RunStatus;
  input: unknown;
  summary: unknown;
  error: string | null;
  progress: { done: number; total?: number; note?: string } | null;
  itemsOk: number;
  itemsFailed: number;
  itemsSkipped: number;
  parentRunId: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}
interface RunDbRow {
  id: string;
  automation_id: string;
  automation_version: string | null;
  instance_id: string | null;
  scope: string | null;
  trigger_type: TriggerType;
  status: RunStatus;
  input: string | null;
  summary: string | null;
  error: string | null;
  progress: string | null;
  items_ok: number;
  items_failed: number;
  items_skipped: number;
  parent_run_id: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}
const toRun = (r: RunDbRow): RunRow => ({
  id: r.id,
  automationId: r.automation_id,
  automationVersion: r.automation_version,
  scope: r.scope,
  trigger: r.trigger_type,
  status: r.status,
  input: parse(r.input, null),
  summary: parse(r.summary, null),
  error: r.error,
  progress: parse(r.progress, null),
  itemsOk: r.items_ok,
  itemsFailed: r.items_failed,
  itemsSkipped: r.items_skipped,
  parentRunId: r.parent_run_id,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

export interface EventRow {
  id: number;
  runId: string;
  ts: number;
  level: EventLevel;
  kind: EventKind;
  step: string | null;
  message: string;
  data: unknown;
}
interface EventDbRow {
  id: number;
  run_id: string;
  ts: number;
  level: EventLevel;
  kind: EventKind;
  step: string | null;
  message: string;
  data: string | null;
}
const toEvent = (r: EventDbRow): EventRow => ({ id: r.id, runId: r.run_id, ts: r.ts, level: r.level, kind: r.kind, step: r.step, message: r.message, data: parse(r.data, null) });

export interface ItemRow {
  id: number;
  runId: string;
  ts: number;
  key: string;
  status: ItemStatus;
  label: string | null;
  detail: string | null;
  error: string | null;
}
interface ItemDbRow {
  id: number;
  run_id: string;
  ts: number;
  item_key: string;
  status: ItemStatus;
  label: string | null;
  detail: string | null;
  error: string | null;
}
const toItem = (r: ItemDbRow): ItemRow => ({ id: r.id, runId: r.run_id, ts: r.ts, key: r.item_key, status: r.status, label: r.label, detail: r.detail, error: r.error });

export interface RunFilter {
  automationId?: string;
  scope?: string;
  status?: RunStatus | RunStatus[];
  trigger?: TriggerType;
  since?: number;
  until?: number;
  /** Esconde execuções com status "ignorado" (ex.: webhooks que não eram para esta automação). */
  hideIgnored?: boolean;
  limit?: number;
  offset?: number;
}

export interface SearchFilter {
  automationId?: string;
  level?: EventLevel;
  since?: number;
  limit?: number;
}

export class RunsStore {
  constructor(private readonly db: DB) {}

  create(r: { id: string; automationId: string; automationVersion?: string; scope?: string; trigger: TriggerType; input?: unknown; parentRunId?: string; status?: RunStatus; now?: number }): void {
    this.db.run(
      `INSERT INTO runs (id, automation_id, automation_version, scope, trigger_type, status, input, parent_run_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      r.id, r.automationId, r.automationVersion, r.scope, r.trigger, r.status ?? 'queued', r.input === undefined ? null : JSON.stringify(r.input), r.parentRunId, r.now ?? Date.now(),
    );
  }

  setRunning(id: string, now = Date.now()): void {
    this.db.run("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?", now, id);
  }

  setProgress(id: string, p: { done: number; total?: number; note?: string }): void {
    this.db.run('UPDATE runs SET progress = ? WHERE id = ?', JSON.stringify(p), id);
  }

  finish(id: string, f: { status: RunStatus; summary?: unknown; error?: string; itemsOk: number; itemsFailed: number; itemsSkipped: number; now?: number }): void {
    this.db.run(
      `UPDATE runs SET status=?, summary=?, error=?, items_ok=?, items_failed=?, items_skipped=?, finished_at=?,
         started_at = COALESCE(started_at, ?) WHERE id = ?`,
      f.status, f.summary === undefined ? null : JSON.stringify(f.summary), f.error ?? null, f.itemsOk, f.itemsFailed, f.itemsSkipped, f.now ?? Date.now(), f.now ?? Date.now(), id,
    );
  }

  get(id: string): RunRow | undefined {
    const r = this.db.get<RunDbRow>('SELECT * FROM runs WHERE id = ?', id);
    return r ? toRun(r) : undefined;
  }

  private where(f: RunFilter): { sql: string; params: unknown[] } {
    const where: string[] = [];
    const p: unknown[] = [];
    if (f.automationId) (where.push('automation_id = ?'), p.push(f.automationId));
    if (f.scope) (where.push('scope = ?'), p.push(f.scope));
    if (f.trigger) (where.push('trigger_type = ?'), p.push(f.trigger));
    if (f.status) {
      const list = Array.isArray(f.status) ? f.status : [f.status];
      where.push(`status IN (${list.map(() => '?').join(',')})`);
      p.push(...list);
    }
    if (f.since !== undefined) (where.push('created_at >= ?'), p.push(f.since));
    if (f.until !== undefined) (where.push('created_at <= ?'), p.push(f.until));
    if (f.hideIgnored) where.push("status <> 'ignored'");
    return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params: p };
  }

  list(f: RunFilter = {}): RunRow[] {
    const { sql: w, params } = this.where(f);
    return this.db.all<RunDbRow>(`SELECT * FROM runs ${w} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...params, Math.min(f.limit ?? 50, 500), f.offset ?? 0).map(toRun);
  }

  count(f: RunFilter = {}): number {
    const { sql: w, params } = this.where(f);
    return this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM runs ${w}`, ...params)?.n ?? 0;
  }

  /** Quantas execuções por status desde `since` (opcionalmente de uma automação). */
  statusCounts(since: number, automationId?: string): Record<string, number> {
    const rows = automationId
      ? this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) n FROM runs WHERE created_at >= ? AND automation_id = ? GROUP BY status', since, automationId)
      : this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) n FROM runs WHERE created_at >= ? GROUP BY status', since);
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  /** Execuções por dia e status (dia no fuso dado por `tzOffsetSec`). */
  dailyCounts(since: number, tzOffsetSec: number): Array<{ day: string; status: string; n: number }> {
    return this.db.all(
      "SELECT strftime('%Y-%m-%d', created_at / 1000 + ?, 'unixepoch') AS day, status, COUNT(*) AS n FROM runs WHERE created_at >= ? GROUP BY day, status ORDER BY day",
      tzOffsetSec, since,
    );
  }

  /** Última execução "de verdade" (ignora as ignoradas) de uma automação e/ou conta. */
  lastRun(f: { automationId?: string; scope?: string }): RunRow | undefined {
    const { sql: w, params } = this.where({ ...f, hideIgnored: true });
    const r = this.db.get<RunDbRow>(`SELECT * FROM runs ${w} ORDER BY created_at DESC LIMIT 1`, ...params);
    return r ? toRun(r) : undefined;
  }

  addEvent(e: { runId: string; level: EventLevel; kind: EventKind; step?: string | null; message: string; data?: unknown; ts?: number }): number {
    let data: string | null = null;
    if (e.data !== undefined && e.data !== null) {
      data = JSON.stringify(e.data);
      if (data.length > MAX_DATA_CHARS) data = JSON.stringify({ truncado: true, inicio: data.slice(0, MAX_DATA_CHARS) });
    }
    return this.db.run('INSERT INTO run_events (run_id, ts, level, kind, step, message, data) VALUES (?,?,?,?,?,?,?)', e.runId, e.ts ?? Date.now(), e.level, e.kind, e.step ?? null, e.message, data).lastInsertRowid;
  }

  events(runId: string, o: { afterId?: number; limit?: number; level?: EventLevel; kind?: EventKind; q?: string } = {}): EventRow[] {
    const where = ['e.run_id = ?', 'e.id > ?'];
    const p: unknown[] = [runId, o.afterId ?? 0];
    if (o.level) (where.push('e.level = ?'), p.push(o.level));
    if (o.kind) (where.push('e.kind = ?'), p.push(o.kind));
    const fts = o.q ? ftsQuery(o.q) : null;
    if (o.q && !fts) return [];
    if (fts) (where.push('e.id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH ?)'), p.push(fts));
    return this.db.all<EventDbRow>(`SELECT e.* FROM run_events e WHERE ${where.join(' AND ')} ORDER BY e.id LIMIT ?`, ...p, Math.min(o.limit ?? 1000, 5000)).map(toEvent);
  }

  eventCounts(runId: string): Record<string, number> {
    const rows = this.db.all<{ level: string; n: number }>('SELECT level, COUNT(*) n FROM run_events WHERE run_id = ? GROUP BY level', runId);
    return Object.fromEntries(rows.map((r) => [r.level, r.n]));
  }

  addItem(i: { runId: string; key: string; status: ItemStatus; label?: string; detail?: string; error?: string; ts?: number }): void {
    this.db.run('INSERT INTO run_items (run_id, ts, item_key, status, label, detail, error) VALUES (?,?,?,?,?,?,?)', i.runId, i.ts ?? Date.now(), i.key, i.status, i.label, i.detail, i.error);
  }

  items(runId: string, o: { status?: ItemStatus; afterId?: number; limit?: number; q?: string } = {}): ItemRow[] {
    const where = ['i.run_id = ?', 'i.id > ?'];
    const p: unknown[] = [runId, o.afterId ?? 0];
    if (o.status) (where.push('i.status = ?'), p.push(o.status));
    const fts = o.q ? ftsQuery(o.q) : null;
    if (o.q && !fts) return [];
    if (fts) (where.push('i.id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH ?)'), p.push(fts));
    return this.db.all<ItemDbRow>(`SELECT i.* FROM run_items i WHERE ${where.join(' AND ')} ORDER BY i.id LIMIT ?`, ...p, Math.min(o.limit ?? 1000, 20000)).map(toItem);
  }

  /** Erros do tipo "falhou" de uma execução, agrupados (o texto do erro é a chave). */
  failedItemErrors(runId: string): Array<{ error: string; n: number }> {
    return this.db.all("SELECT COALESCE(error, '(sem mensagem)') AS error, COUNT(*) AS n FROM run_items WHERE run_id = ? AND status = 'failed' GROUP BY error ORDER BY n DESC LIMIT 500", runId);
  }

  /** Busca de texto nos logs (todas as automações, últimos 30 dias). */
  searchEvents(text: string, f: SearchFilter = {}): Array<EventRow & { automationId: string }> {
    const q = ftsQuery(text);
    if (!q) return [];
    const where = ['events_fts MATCH ?'];
    const p: unknown[] = [q];
    if (f.automationId) (where.push('r.automation_id = ?'), p.push(f.automationId));
    if (f.level) (where.push('e.level = ?'), p.push(f.level));
    if (f.since !== undefined) (where.push('e.ts >= ?'), p.push(f.since));
    const rows = this.db.all<EventDbRow & { automation_id: string }>(
      `SELECT e.*, r.automation_id FROM events_fts JOIN run_events e ON e.id = events_fts.rowid JOIN runs r ON r.id = e.run_id
       WHERE ${where.join(' AND ')} ORDER BY e.id DESC LIMIT ?`,
      ...p, Math.min(f.limit ?? 100, 500),
    );
    return rows.map((r) => ({ ...toEvent(r), automationId: r.automation_id }));
  }

  /** Busca de texto nos itens (ex.: nome, telefone ou CPF do paciente). */
  searchItems(text: string, f: SearchFilter = {}): Array<ItemRow & { automationId: string }> {
    const q = ftsQuery(text);
    if (!q) return [];
    const where = ['items_fts MATCH ?'];
    const p: unknown[] = [q];
    if (f.automationId) (where.push('r.automation_id = ?'), p.push(f.automationId));
    if (f.since !== undefined) (where.push('i.ts >= ?'), p.push(f.since));
    const rows = this.db.all<ItemDbRow & { automation_id: string }>(
      `SELECT i.*, r.automation_id FROM items_fts JOIN run_items i ON i.id = items_fts.rowid JOIN runs r ON r.id = i.run_id
       WHERE ${where.join(' AND ')} ORDER BY i.id DESC LIMIT ?`,
      ...p, Math.min(f.limit ?? 100, 500),
    );
    return rows.map((r) => ({ ...toItem(r), automationId: r.automation_id }));
  }

  /** No boot: o que ficou "em andamento" de um processo anterior foi interrompido. */
  markInterrupted(now = Date.now()): number {
    const ids = this.db.all<{ id: string }>("SELECT id FROM runs WHERE status IN ('queued','running')");
    for (const { id } of ids) {
      this.addEvent({ runId: id, level: 'warn', kind: 'system', message: 'Execução interrompida: o servidor foi reiniciado enquanto ela estava em andamento', ts: now });
      this.db.run("UPDATE runs SET status = 'interrupted', error = 'Servidor reiniciado durante a execução', finished_at = ? WHERE id = ?", now, id);
    }
    return ids.length;
  }

  purge(cutoff: number): { runs: number; events: number; items: number } {
    const batched = (sql: string): number => {
      let total = 0;
      for (;;) {
        const { changes } = this.db.run(sql, cutoff);
        total += changes;
        if (changes < 5000) return total;
      }
    };
    return {
      events: batched('DELETE FROM run_events WHERE id IN (SELECT id FROM run_events WHERE ts < ? LIMIT 5000)'),
      items: batched('DELETE FROM run_items WHERE id IN (SELECT id FROM run_items WHERE ts < ? LIMIT 5000)'),
      runs: batched("DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE created_at < ? AND status NOT IN ('queued','running') LIMIT 5000)"),
    };
  }
}

// ───────────────────────────── Estado persistente das automações ─────────────────────────────

/** Memória chave→valor de cada automação por conta. NÃO é apagada pela retenção de 30 dias dos logs. */
export class StateStore {
  constructor(private readonly db: DB) {}

  get<T = unknown>(owner: string, key: string): T | undefined {
    const r = this.db.get<{ value: string }>('SELECT value FROM state WHERE owner = ? AND key = ?', owner, key);
    return r ? parse<T | undefined>(r.value, undefined) : undefined;
  }

  set(owner: string, key: string, value: unknown, now = Date.now()): void {
    this.db.run('INSERT INTO state (owner, key, value, updated_at) VALUES (?,?,?,?) ON CONFLICT(owner, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', owner, key, JSON.stringify(value), now);
  }

  delete(owner: string, key: string): void {
    this.db.run('DELETE FROM state WHERE owner = ? AND key = ?', owner, key);
  }

  keys(owner: string, prefix = ''): string[] {
    return this.db.all<{ key: string }>("SELECT key FROM state WHERE owner = ? AND key LIKE ? ESCAPE '\\' ORDER BY key", owner, prefix.replace(/[\\%_]/g, '\\$&') + '%').map((r) => r.key);
  }
}

// ───────────────────────────── Retenção ─────────────────────────────

export function purgeOlderThan(db: DB, runs: RunsStore, days: number, now = Date.now()) {
  const cutoff = now - days * 86_400_000;
  const r = runs.purge(cutoff);
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(2000);'); // devolve espaço ao disco
  } catch {
    /* manutenção é best-effort */
  }
  return { ...r, cutoff };
}
