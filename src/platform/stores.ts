import { randomBytes } from 'node:crypto';
import { open, seal } from './crypto.js';
import { DB, ftsQuery } from './db.js';

export type RunStatus = 'queued' | 'running' | 'ok' | 'partial' | 'ignored' | 'failed' | 'cancelled' | 'interrupted';
export type TriggerType = 'webhook' | 'schedule' | 'manual' | 'inbox' | 'api';
export type ItemStatus = 'ok' | 'failed' | 'skipped';
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';
export type EventKind = 'log' | 'step' | 'http' | 'progress' | 'system';

export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const assertId = (id: string, what: string) => {
  if (!ID_PATTERN.test(id)) throw new Error(`${what} inválido ("${id}"): use minúsculas, números, - e _ (2 a 63 caracteres)`);
};
const parse = <T>(s: string | null | undefined, fallback: T): T => {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};
const MAX_DATA_CHARS = 8000;

// ───────────────────────────── Conexões (credenciais criptografadas) ─────────────────────────────

export interface ConnectionPublic {
  id: string;
  system: string;
  name: string;
  config: Record<string, unknown>;
  /** Nomes dos segredos guardados (nunca os valores). */
  secretKeys: string[];
  createdAt: number;
  updatedAt: number;
}
export interface ConnectionFull extends ConnectionPublic {
  secrets: Record<string, string>;
}
interface ConnectionRow {
  id: string;
  system: string;
  name: string;
  secrets_enc: Uint8Array;
  config: string;
  created_at: number;
  updated_at: number;
}

export class ConnectionsStore {
  constructor(
    private readonly db: DB,
    private readonly key: Buffer | null,
  ) {}

  get hasKey(): boolean {
    return this.key !== null;
  }

  private requireKey(): Buffer {
    if (!this.key) throw new Error('APP_SECRET_KEY não configurada: ela é necessária para guardar e ler Conexões (credenciais).');
    return this.key;
  }

  private toFull(r: ConnectionRow): ConnectionFull {
    const secrets = parse<Record<string, string>>(open(this.requireKey(), r.secrets_enc), {});
    return { id: r.id, system: r.system, name: r.name, config: parse(r.config, {}), secretKeys: Object.keys(secrets), secrets, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  create(i: { id: string; system: string; name: string; secrets: Record<string, string>; config?: Record<string, unknown>; now?: number }): ConnectionPublic {
    assertId(i.id, 'id da conexão');
    const now = i.now ?? Date.now();
    this.db.run(
      'INSERT INTO connections (id, system, name, secrets_enc, config, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
      i.id, i.system, i.name, seal(this.requireKey(), JSON.stringify(i.secrets)), JSON.stringify(i.config ?? {}), now, now,
    );
    return this.getPublic(i.id)!;
  }

  /** Atualiza nome/config e MESCLA os segredos informados com os existentes. */
  update(id: string, patch: { name?: string; secrets?: Record<string, string>; config?: Record<string, unknown>; now?: number }): ConnectionPublic {
    const cur = this.get(id);
    if (!cur) throw new Error(`Conexão "${id}" não existe`);
    this.db.run(
      'UPDATE connections SET name = ?, secrets_enc = ?, config = ?, updated_at = ? WHERE id = ?',
      patch.name ?? cur.name, seal(this.requireKey(), JSON.stringify({ ...cur.secrets, ...(patch.secrets ?? {}) })), JSON.stringify(patch.config ?? cur.config), patch.now ?? Date.now(), id,
    );
    return this.getPublic(id)!;
  }

  /** Com os segredos descriptografados (uso interno das automações). */
  get(id: string): ConnectionFull | undefined {
    const r = this.db.get<ConnectionRow>('SELECT * FROM connections WHERE id = ?', id);
    return r ? this.toFull(r) : undefined;
  }

  getPublic(id: string): ConnectionPublic | undefined {
    const c = this.get(id);
    if (!c) return undefined;
    const { secrets: _s, ...pub } = c;
    return pub;
  }

  list(): ConnectionPublic[] {
    return this.db.all<ConnectionRow>('SELECT * FROM connections ORDER BY name').map((r) => {
      const { secrets: _s, ...pub } = this.toFull(r);
      return pub;
    });
  }

  usedBy(id: string): string[] {
    return this.db
      .all<{ id: string; connections: string }>('SELECT id, connections FROM instances')
      .filter((i) => Object.values(parse<Record<string, string>>(i.connections, {})).includes(id))
      .map((i) => i.id);
  }

  delete(id: string): void {
    const users = this.usedBy(id);
    if (users.length) throw new Error(`Conexão "${id}" está em uso pelas instâncias: ${users.join(', ')}`);
    this.db.run('DELETE FROM connections WHERE id = ?', id);
  }
}

// ───────────────────────────── Instâncias (automação × clínica/escopo) ─────────────────────────────

export interface Instance {
  id: string;
  automationId: string;
  name: string;
  scope: string | null;
  enabled: boolean;
  config: Record<string, unknown>;
  /** papel -> id da conexão (ex.: { crm: "infinitecrm-clinica-x" }) */
  connections: Record<string, string>;
  scheduleCron: string | null;
  scheduleTz: string;
  nextRunAt: number | null;
  webhookToken: string;
  createdAt: number;
  updatedAt: number;
}
interface InstanceRow {
  id: string;
  automation_id: string;
  name: string;
  scope: string | null;
  enabled: number;
  config: string;
  connections: string;
  schedule_cron: string | null;
  schedule_tz: string;
  next_run_at: number | null;
  webhook_token: string;
  created_at: number;
  updated_at: number;
}
const toInstance = (r: InstanceRow): Instance => ({
  id: r.id,
  automationId: r.automation_id,
  name: r.name,
  scope: r.scope,
  enabled: r.enabled === 1,
  config: parse(r.config, {}),
  connections: parse(r.connections, {}),
  scheduleCron: r.schedule_cron,
  scheduleTz: r.schedule_tz,
  nextRunAt: r.next_run_at,
  webhookToken: r.webhook_token,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export interface NewInstance {
  id: string;
  automationId: string;
  name: string;
  scope?: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
  connections?: Record<string, string>;
  scheduleCron?: string;
  scheduleTz?: string;
  now?: number;
}

export class InstancesStore {
  constructor(private readonly db: DB) {}

  create(i: NewInstance): Instance {
    assertId(i.id, 'id da instância');
    const now = i.now ?? Date.now();
    this.db.run(
      `INSERT INTO instances (id, automation_id, name, scope, enabled, config, connections, schedule_cron, schedule_tz, webhook_token, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      i.id, i.automationId, i.name, i.scope ?? null, i.enabled ?? false, JSON.stringify(i.config ?? {}), JSON.stringify(i.connections ?? {}),
      i.scheduleCron ?? null, i.scheduleTz ?? 'America/Sao_Paulo', randomBytes(24).toString('hex'), now, now,
    );
    return this.get(i.id)!;
  }

  get(id: string): Instance | undefined {
    const r = this.db.get<InstanceRow>('SELECT * FROM instances WHERE id = ?', id);
    return r ? toInstance(r) : undefined;
  }

  list(filter: { automationId?: string } = {}): Instance[] {
    const rows = filter.automationId
      ? this.db.all<InstanceRow>('SELECT * FROM instances WHERE automation_id = ? ORDER BY name', filter.automationId)
      : this.db.all<InstanceRow>('SELECT * FROM instances ORDER BY automation_id, name');
    return rows.map(toInstance);
  }

  update(id: string, p: Partial<Pick<Instance, 'name' | 'scope' | 'config' | 'connections' | 'scheduleCron' | 'scheduleTz' | 'enabled'>>, now = Date.now()): Instance {
    const cur = this.get(id);
    if (!cur) throw new Error(`Instância "${id}" não existe`);
    const n = { ...cur, ...p };
    // mudou agenda/estado: recalcula a próxima execução no próximo ciclo do agendador
    this.db.run(
      `UPDATE instances SET name=?, scope=?, enabled=?, config=?, connections=?, schedule_cron=?, schedule_tz=?, next_run_at=NULL, updated_at=? WHERE id=?`,
      n.name, n.scope, n.enabled, JSON.stringify(n.config), JSON.stringify(n.connections), n.scheduleCron, n.scheduleTz, now, id,
    );
    return this.get(id)!;
  }

  setEnabled(id: string, enabled: boolean): Instance {
    return this.update(id, { enabled });
  }

  rotateToken(id: string): Instance {
    this.db.run('UPDATE instances SET webhook_token = ?, updated_at = ? WHERE id = ?', randomBytes(24).toString('hex'), Date.now(), id);
    return this.get(id)!;
  }

  setNextRun(id: string, at: number | null): void {
    this.db.run('UPDATE instances SET next_run_at = ? WHERE id = ?', at, id);
  }

  schedulable(): Instance[] {
    return this.db.all<InstanceRow>("SELECT * FROM instances WHERE enabled = 1 AND schedule_cron IS NOT NULL AND schedule_cron <> ''").map(toInstance);
  }

  delete(id: string): void {
    this.db.run('DELETE FROM instances WHERE id = ?', id);
  }
}

// ───────────────────────────── Execuções, eventos e itens ─────────────────────────────

export interface RunRow {
  id: string;
  automationId: string;
  automationVersion: string | null;
  instanceId: string | null;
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
  instanceId: r.instance_id,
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
  instanceId?: string;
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

  create(r: { id: string; automationId: string; automationVersion?: string; instanceId?: string; scope?: string; trigger: TriggerType; input?: unknown; parentRunId?: string; status?: RunStatus; now?: number }): void {
    this.db.run(
      `INSERT INTO runs (id, automation_id, automation_version, instance_id, scope, trigger_type, status, input, parent_run_id, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      r.id, r.automationId, r.automationVersion, r.instanceId, r.scope, r.trigger, r.status ?? 'queued', r.input === undefined ? null : JSON.stringify(r.input), r.parentRunId, r.now ?? Date.now(),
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
    if (f.instanceId) (where.push('instance_id = ?'), p.push(f.instanceId));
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

  /** Última execução "de verdade" (ignora as ignoradas) de uma automação ou instância. */
  lastRun(f: { automationId?: string; instanceId?: string }): RunRow | undefined {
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

// ───────────────────────────── Fila de entrada (webhooks recebidos) ─────────────────────────────

export type InboxStatus = 'pending' | 'processing' | 'done' | 'ignored' | 'failed';
export interface InboxRow {
  id: number;
  instanceId: string;
  idempotencyKey: string | null;
  payload: unknown;
  status: InboxStatus;
  attempts: number;
  reason: string | null;
  runId: string | null;
  receivedAt: number;
  nextAttemptAt: number;
  finishedAt: number | null;
}
interface InboxDbRow {
  id: number;
  instance_id: string;
  idempotency_key: string | null;
  payload: string;
  status: InboxStatus;
  attempts: number;
  reason: string | null;
  run_id: string | null;
  received_at: number;
  next_attempt_at: number;
  finished_at: number | null;
}
const toInbox = (r: InboxDbRow): InboxRow => ({
  id: r.id,
  instanceId: r.instance_id,
  idempotencyKey: r.idempotency_key,
  payload: parse(r.payload, null),
  status: r.status,
  attempts: r.attempts,
  reason: r.reason,
  runId: r.run_id,
  receivedAt: r.received_at,
  nextAttemptAt: r.next_attempt_at,
  finishedAt: r.finished_at,
});

/**
 * Entrada durável: o webhook é GRAVADO antes de responder 200; se o servidor cair, nada se perde.
 * A mesma chave de idempotência (ex.: id da mensagem) só entra uma vez por instância.
 */
export class InboxStore {
  constructor(private readonly db: DB) {}

  enqueue(i: { instanceId: string; idempotencyKey?: string; payload: unknown; status?: InboxStatus; reason?: string; now?: number }): { id: number; duplicate: boolean } {
    const now = i.now ?? Date.now();
    const r = this.db.run(
      `INSERT OR IGNORE INTO inbox (instance_id, idempotency_key, payload, status, reason, received_at, next_attempt_at, finished_at)
       VALUES (?,?,?,?,?,?,?,?)`,
      i.instanceId, i.idempotencyKey, JSON.stringify(i.payload), i.status ?? 'pending', i.reason, now, now, i.status && i.status !== 'pending' ? now : null,
    );
    if (r.changes === 0) {
      const existing = this.db.get<{ id: number }>('SELECT id FROM inbox WHERE instance_id = ? AND idempotency_key = ?', i.instanceId, i.idempotencyKey);
      return { id: existing?.id ?? 0, duplicate: true };
    }
    return { id: r.lastInsertRowid, duplicate: false };
  }

  /** Pega itens prontos para processar e já marca como "processing" (atomicamente). */
  claim(limit: number, now = Date.now()): InboxRow[] {
    return this.db.tx(() => {
      const rows = this.db.all<InboxDbRow>("SELECT * FROM inbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id LIMIT ?", now, limit);
      for (const r of rows) this.db.run("UPDATE inbox SET status = 'processing', attempts = attempts + 1 WHERE id = ?", r.id);
      return rows.map((r) => toInbox({ ...r, status: 'processing', attempts: r.attempts + 1 }));
    });
  }

  finish(id: number, f: { status: 'done' | 'ignored' | 'failed'; runId?: string; reason?: string; now?: number }): void {
    this.db.run('UPDATE inbox SET status = ?, run_id = COALESCE(?, run_id), reason = ?, finished_at = ? WHERE id = ?', f.status, f.runId, f.reason, f.now ?? Date.now(), id);
  }

  /** Volta para a fila para tentar de novo em `at`. Com `refund`, a tentativa não conta (ex.: só estava ocupado). */
  retryAt(id: number, at: number, reason?: string, runId?: string, refund = false): void {
    this.db.run("UPDATE inbox SET status = 'pending', next_attempt_at = ?, reason = ?, run_id = COALESCE(?, run_id), attempts = MAX(0, attempts - ?) WHERE id = ?", at, reason, runId, refund ? 1 : 0, id);
  }

  /** No boot: o que estava "processing" volta para a fila (entrega pelo menos uma vez). */
  recoverProcessing(): number {
    return this.db.run("UPDATE inbox SET status = 'pending' WHERE status = 'processing'").changes;
  }

  get(id: number): InboxRow | undefined {
    const r = this.db.get<InboxDbRow>('SELECT * FROM inbox WHERE id = ?', id);
    return r ? toInbox(r) : undefined;
  }

  list(f: { instanceId?: string; status?: InboxStatus; limit?: number; offset?: number } = {}): InboxRow[] {
    const where: string[] = [];
    const p: unknown[] = [];
    if (f.instanceId) (where.push('instance_id = ?'), p.push(f.instanceId));
    if (f.status) (where.push('status = ?'), p.push(f.status));
    return this.db
      .all<InboxDbRow>(`SELECT * FROM inbox ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ? OFFSET ?`, ...p, Math.min(f.limit ?? 50, 500), f.offset ?? 0)
      .map(toInbox);
  }

  counts(since: number): Record<string, number> {
    const rows = this.db.all<{ status: string; n: number }>('SELECT status, COUNT(*) n FROM inbox WHERE received_at >= ? GROUP BY status', since);
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  count(f: { instanceId?: string; status?: InboxStatus } = {}): number {
    const where: string[] = [];
    const p: unknown[] = [];
    if (f.instanceId) (where.push('instance_id = ?'), p.push(f.instanceId));
    if (f.status) (where.push('status = ?'), p.push(f.status));
    return this.db.get<{ n: number }>(`SELECT COUNT(*) n FROM inbox ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, ...p)?.n ?? 0;
  }

  purge(cutoff: number): number {
    let total = 0;
    for (;;) {
      const { changes } = this.db.run("DELETE FROM inbox WHERE id IN (SELECT id FROM inbox WHERE received_at < ? AND status <> 'pending' AND status <> 'processing' LIMIT 5000)", cutoff);
      total += changes;
      if (changes < 5000) return total;
    }
  }
}

// ───────────────────────────── Estado persistente das automações ─────────────────────────────

/** Memória chave→valor de cada instância. NÃO é apagada pela retenção de 30 dias dos logs. */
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

export function purgeOlderThan(db: DB, runs: RunsStore, inbox: InboxStore, days: number, now = Date.now()) {
  const cutoff = now - days * 86_400_000;
  const r = runs.purge(cutoff);
  const inboxRows = inbox.purge(cutoff);
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(2000);'); // devolve espaço ao disco
  } catch {
    /* manutenção é best-effort */
  }
  return { ...r, inbox: inboxRows, cutoff };
}
