import { randomBytes } from 'node:crypto';
import { Keyring, open, seal } from './crypto.js';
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
  key_id: string | null;
  created_at: number;
  updated_at: number;
}

export class ConnectionsStore {
  private readonly keys: Keyring | null;

  constructor(
    private readonly db: DB,
    keys: Keyring | Buffer | null,
  ) {
    this.keys = keys === null ? null : keys instanceof Keyring ? keys : new Keyring(keys);
  }

  get hasKey(): boolean {
    return this.keys !== null;
  }

  private requireKeys(): Keyring {
    if (!this.keys) throw new Error('APP_SECRET_KEY não configurada: ela é necessária para guardar e ler Conexões (credenciais).');
    return this.keys;
  }

  /** Cifra com a chave ATUAL, amarrando o texto cifrado ao id da conexão (AAD). */
  private sealFor(id: string, secrets: Record<string, string>): { blob: Buffer; keyId: string } {
    const k = this.requireKeys().current;
    return { blob: seal(k.key, JSON.stringify(secrets), `connection:${id}`), keyId: k.id };
  }

  private openRow(r: ConnectionRow): string {
    const keys = this.requireKeys();
    if (r.key_id) {
      const key = keys.get(r.key_id);
      if (!key) throw new Error(`A conexão "${r.id}" foi cifrada com uma chave que não está configurada (id ${r.key_id}). Defina a chave antiga em APP_SECRET_KEY_PREVIOUS.`);
      return open(key, r.secrets_enc, `connection:${r.id}`);
    }
    // formato antigo (sem id de chave e sem AAD): tenta as chaves conhecidas
    for (const key of keys.all()) {
      try {
        return open(key, r.secrets_enc);
      } catch {
        /* tenta a próxima */
      }
    }
    throw new Error(`Não foi possível abrir a conexão "${r.id}" com as chaves configuradas`);
  }

  private toFull(r: ConnectionRow): ConnectionFull {
    const secrets = parse<Record<string, string>>(this.openRow(r), {});
    return { id: r.id, system: r.system, name: r.name, config: parse(r.config, {}), secretKeys: Object.keys(secrets), secrets, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  create(i: { id: string; system: string; name: string; secrets: Record<string, string>; config?: Record<string, unknown>; now?: number }): ConnectionPublic {
    assertId(i.id, 'id da conexão');
    const now = i.now ?? Date.now();
    const { blob, keyId } = this.sealFor(i.id, i.secrets);
    this.db.run(
      'INSERT INTO connections (id, system, name, secrets_enc, key_id, config, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
      i.id, i.system, i.name, blob, keyId, JSON.stringify(i.config ?? {}), now, now,
    );
    return this.getPublic(i.id)!;
  }

  /** Recifra todas as conexões com a chave ATUAL (depois de trocar a APP_SECRET_KEY). Devolve quantas mudaram. */
  rotate(): number {
    const current = this.requireKeys().current.id;
    return this.db.tx(() => {
      let n = 0;
      for (const r of this.db.all<ConnectionRow>('SELECT * FROM connections')) {
        if (r.key_id === current) continue;
        const { blob, keyId } = this.sealFor(r.id, parse<Record<string, string>>(this.openRow(r), {}));
        this.db.run('UPDATE connections SET secrets_enc = ?, key_id = ? WHERE id = ?', blob, keyId, r.id);
        n++;
      }
      return n;
    });
  }

  /** Quantas conexões ainda não estão cifradas com a chave atual. */
  pendingRotation(): number {
    if (!this.keys) return 0;
    return this.db.get<{ n: number }>('SELECT COUNT(*) n FROM connections WHERE key_id IS NULL OR key_id <> ?', this.keys.current.id)?.n ?? 0;
  }

  /** Atualiza nome/config e MESCLA os segredos informados com os existentes. */
  update(id: string, patch: { name?: string; secrets?: Record<string, string>; config?: Record<string, unknown>; now?: number }): ConnectionPublic {
    const cur = this.get(id);
    if (!cur) throw new Error(`Conexão "${id}" não existe`);
    const { blob, keyId } = this.sealFor(id, { ...cur.secrets, ...(patch.secrets ?? {}) });
    this.db.run(
      'UPDATE connections SET name = ?, secrets_enc = ?, key_id = ?, config = ?, updated_at = ? WHERE id = ?',
      patch.name ?? cur.name, blob, keyId, JSON.stringify(patch.config ?? cur.config), patch.now ?? Date.now(), id,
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

  create(r: { id: string; automationId: string; automationVersion?: string; instanceId?: string; scope?: string; trigger: TriggerType; input?: unknown; parentRunId?: string; status?: RunStatus; concurrencyKey?: string; owner?: string; now?: number }): void {
    const now = r.now ?? Date.now();
    this.db.run(
      `INSERT INTO runs (id, automation_id, automation_version, instance_id, scope, trigger_type, status, input, parent_run_id, concurrency_key, owner, heartbeat_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      r.id, r.automationId, r.automationVersion, r.instanceId, r.scope, r.trigger, r.status ?? 'queued', r.input === undefined ? null : JSON.stringify(r.input), r.parentRunId,
      r.concurrencyKey, r.owner, r.owner ? now : null, now,
    );
  }

  /** Execuções ativas (em qualquer processo) com esta chave de concorrência. */
  activeByKey(key: string): Array<{ id: string; owner: string | null; heartbeatAt: number | null }> {
    return this.db
      .all<{ id: string; owner: string | null; heartbeat_at: number | null }>("SELECT id, owner, heartbeat_at FROM runs WHERE concurrency_key = ? AND status IN ('queued','running')", key)
      .map((r) => ({ id: r.id, owner: r.owner, heartbeatAt: r.heartbeat_at }));
  }

  /**
   * Cria a execução SE nenhum OUTRO processo vivo tiver uma execução ativa com a mesma chave (tudo numa transação:
   * dois processos não passam juntos). Execuções de donos mortos são interrompidas no caminho.
   */
  createExclusive(r: Parameters<RunsStore['create']>[0], isAlive: (owner: string | null, heartbeatAt: number | null) => boolean): { conflictWith?: string } {
    return this.db.tx(() => {
      if (r.concurrencyKey) {
        for (const a of this.activeByKey(r.concurrencyKey)) {
          if (a.owner && a.owner === r.owner) continue; // mesmo processo: a trava em memória decide (fila ou recusa)
          if (isAlive(a.owner, a.heartbeatAt)) return { conflictWith: a.id };
          this.interrupt(a.id, 'o processo que a executava parou de responder');
        }
      }
      this.create(r);
      return {};
    });
  }

  /** "Estou vivo": renova o batimento de todas as execuções ativas deste processo. */
  heartbeat(owner: string, now = Date.now()): void {
    this.db.run("UPDATE runs SET heartbeat_at = ? WHERE owner = ? AND status IN ('queued','running')", now, owner);
  }

  /** Execuções deste processo que alguém (outro processo, a interface) pediu para cancelar. */
  cancelRequested(owner: string): string[] {
    return this.db.all<{ id: string }>("SELECT id FROM runs WHERE owner = ? AND cancel_requested = 1 AND status IN ('queued','running')", owner).map((r) => r.id);
  }

  requestCancel(id: string): boolean {
    return this.db.run("UPDATE runs SET cancel_requested = 1 WHERE id = ? AND status IN ('queued','running')", id).changes > 0;
  }

  /** Execuções ativas e seus donos (para recuperar as que ficaram órfãs). */
  active(): Array<{ id: string; owner: string | null; heartbeatAt: number | null }> {
    return this.db
      .all<{ id: string; owner: string | null; heartbeat_at: number | null }>("SELECT id, owner, heartbeat_at FROM runs WHERE status IN ('queued','running')")
      .map((r) => ({ id: r.id, owner: r.owner, heartbeatAt: r.heartbeat_at }));
  }

  interrupt(id: string, reason: string, now = Date.now()): boolean {
    const changed = this.db.run("UPDATE runs SET status = 'interrupted', error = ?, finished_at = ? WHERE id = ? AND status IN ('queued','running')", reason, now, id).changes > 0;
    if (changed) this.addEvent({ runId: id, level: 'warn', kind: 'system', message: `Execução interrompida: ${reason}`, ts: now });
    return changed;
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

  /** Quando a instância terminou bem (ok/parcial) pela última vez. */
  lastSuccessAt(instanceId: string): number | undefined {
    return this.db.get<{ t: number | null }>("SELECT MAX(finished_at) AS t FROM runs WHERE instance_id = ? AND status IN ('ok','partial')", instanceId)?.t ?? undefined;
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

  /** Todos os itens de uma execução, sem limite e sem carregar tudo na memória (exportação CSV). */
  iterateItems(runId: string, status?: ItemStatus): Generator<ItemRow> {
    const gen = status
      ? this.db.iterate<ItemDbRow>('SELECT * FROM run_items WHERE run_id = ? AND status = ? ORDER BY id', runId, status)
      : this.db.iterate<ItemDbRow>('SELECT * FROM run_items WHERE run_id = ? ORDER BY id', runId);
    return (function* () {
      for (const r of gen) yield toItem(r);
    })();
  }

  /** Erros dos itens que falharam, já agrupados pelo banco (texto exato), com quando apareceram e até 5 exemplos. */
  failedItemGroups(runId: string): Array<{ error: string; n: number; firstAt: number; lastAt: number; samples: Array<{ key: string; label: string | null }> }> {
    const groups = this.db.all<{ error: string; n: number; first_at: number; last_at: number }>(
      "SELECT COALESCE(error, '(sem mensagem)') AS error, COUNT(*) AS n, MIN(ts) AS first_at, MAX(ts) AS last_at, MIN(id) AS first_id FROM run_items WHERE run_id = ? AND status = 'failed' GROUP BY 1 ORDER BY n DESC, first_id LIMIT 200",
      runId,
    );
    return groups.map((g) => ({
      error: g.error,
      n: g.n,
      firstAt: g.first_at,
      lastAt: g.last_at,
      samples: this.db
        .all<{ item_key: string; label: string | null }>("SELECT item_key, label FROM run_items WHERE run_id = ? AND status = 'failed' AND COALESCE(error, '(sem mensagem)') = ? ORDER BY id LIMIT 5", runId, g.error)
        .map((x) => ({ key: x.item_key, label: x.label })),
    }));
  }

  /** Erros do tipo "falhou" de uma execução, agrupados (o texto do erro é a chave). */
  failedItemErrors(runId: string): Array<{ error: string; n: number }> {
    return this.db.all("SELECT COALESCE(error, '(sem mensagem)') AS error, COUNT(*) AS n FROM run_items WHERE run_id = ? AND status = 'failed' GROUP BY error ORDER BY n DESC LIMIT 500", runId);
  }

  /** Busca de texto nos logs (todas as automações, últimos 30 dias). */
  searchEvents(text: string, f: SearchFilter = {}): Array<EventRow & { automationId: string }> {
    const q = ftsQuery(text);
    if (!q) return [];
    const limit = Math.min(f.limit ?? 100, 500);
    const filtered = !!(f.automationId || f.level);
    const where: string[] = [];
    const p: unknown[] = [];
    if (f.automationId) (where.push('r.automation_id = ?'), p.push(f.automationId));
    if (f.level) (where.push('e.level = ?'), p.push(f.level));
    // O FTS percorre do mais novo para o mais velho e PARA ao juntar o suficiente (antes: ordenava todas as ocorrências)
    const rows = this.db.all<EventDbRow & { automation_id: string }>(
      `SELECT e.*, r.automation_id
         FROM (SELECT rowid AS rid FROM events_fts WHERE events_fts MATCH ? AND rowid >= ? ORDER BY rowid DESC LIMIT ?) f
         JOIN run_events e ON e.id = f.rid JOIN runs r ON r.id = e.run_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY e.id DESC LIMIT ?`,
      q, this.minId('run_events', f.since), filtered ? limit * 50 : limit, ...p, limit,
    );
    return rows.map((r) => ({ ...toEvent(r), automationId: r.automation_id }));
  }

  /** Menor id com ts >= since (via índice de ts): vira limite inferior de rowid dentro do FTS. */
  private minId(table: 'run_events' | 'run_items', since: number | undefined): number {
    if (since === undefined) return 0;
    return this.db.get<{ id: number | null }>(`SELECT MIN(id) AS id FROM ${table} WHERE ts >= ?`, since)?.id ?? Number.MAX_SAFE_INTEGER;
  }

  /** Busca de texto nos itens (ex.: nome, telefone ou CPF do paciente). */
  searchItems(text: string, f: SearchFilter = {}): Array<ItemRow & { automationId: string }> {
    const q = ftsQuery(text);
    if (!q) return [];
    const limit = Math.min(f.limit ?? 100, 500);
    const rows = this.db.all<ItemDbRow & { automation_id: string }>(
      `SELECT i.*, r.automation_id
         FROM (SELECT rowid AS rid FROM items_fts WHERE items_fts MATCH ? AND rowid >= ? ORDER BY rowid DESC LIMIT ?) f
         JOIN run_items i ON i.id = f.rid JOIN runs r ON r.id = i.run_id
        ${f.automationId ? 'WHERE r.automation_id = ?' : ''} ORDER BY i.id DESC LIMIT ?`,
      q, this.minId('run_items', f.since), f.automationId ? limit * 50 : limit, ...(f.automationId ? [f.automationId] : []), limit,
    );
    return rows.map((r) => ({ ...toItem(r), automationId: r.automation_id }));
  }

  /** No boot: o que ficou "em andamento" de um processo anterior foi interrompido. */
  /**
   * No boot (e periodicamente): o que ficou "em andamento" sem dono vivo foi interrompido.
   * `isAlive(owner, heartbeatAt)` diz se o processo dono ainda está rodando (ex.: um `ctl run` em paralelo); sem ela, interrompe tudo.
   */
  markInterrupted(now = Date.now(), isAlive?: (owner: string | null, heartbeatAt: number | null) => boolean, reason = 'o servidor foi reiniciado enquanto ela estava em andamento'): number {
    let n = 0;
    for (const r of this.active()) {
      if (isAlive?.(r.owner, r.heartbeatAt)) continue;
      if (this.interrupt(r.id, reason, now)) n++;
    }
    return n;
  }

  private static readonly PURGE_SQL = {
    events: 'DELETE FROM run_events WHERE id IN (SELECT id FROM run_events WHERE ts < ? LIMIT 2000)',
    items: 'DELETE FROM run_items WHERE id IN (SELECT id FROM run_items WHERE ts < ? LIMIT 2000)',
    runs: "DELETE FROM runs WHERE id IN (SELECT id FROM runs WHERE created_at < ? AND status NOT IN ('queued','running') LIMIT 2000)",
  } as const;

  /** Apaga em lotes de 2000. Cada lote é curto; entre eles, `between` pode devolver a vez ao event loop. */
  *purgeBatches(cutoff: number): Generator<void, { runs: number; events: number; items: number }> {
    const out = { runs: 0, events: 0, items: 0 };
    for (const k of ['events', 'items', 'runs'] as const) {
      for (;;) {
        const { changes } = this.db.run(RunsStore.PURGE_SQL[k], cutoff);
        out[k] += changes;
        if (changes < 2000) break;
        yield;
      }
    }
    return out;
  }

  purge(cutoff: number): { runs: number; events: number; items: number } {
    const g = this.purgeBatches(cutoff);
    for (;;) {
      const r = g.next();
      if (r.done) return r.value;
    }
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
    // leitura barata antes: não pega a trava de escrita (BEGIN IMMEDIATE) quando a fila está vazia
    if (!this.db.get("SELECT 1 FROM inbox WHERE status = 'pending' AND next_attempt_at <= ? LIMIT 1", now)) return [];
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

// ───────────────────────────── Sincronização incremental ─────────────────────────────

/**
 * "Impressões digitais" do que já foi enviado a um destino (ex.: hash do contato enviado ao CRM de uma clínica).
 * Permite enviar só o que mudou. NÃO expira com os logs (só o que ficou sem uso por muito tempo).
 */
export class FingerprintStore {
  constructor(private readonly db: DB) {}

  load(owner: string): Map<string, { hash: string; at: number }> {
    const out = new Map<string, { hash: string; at: number }>();
    for (const r of this.db.iterate<{ key: string; hash: string; updated_at: number }>('SELECT key, hash, updated_at FROM fingerprints WHERE owner = ?', owner)) out.set(r.key, { hash: r.hash, at: r.updated_at });
    return out;
  }

  set(owner: string, key: string, hash: string, now = Date.now()): void {
    this.db.run('INSERT INTO fingerprints (owner, key, hash, updated_at) VALUES (?,?,?,?) ON CONFLICT(owner, key) DO UPDATE SET hash = excluded.hash, updated_at = excluded.updated_at', owner, key, hash, now);
  }

  clear(owner: string): number {
    return this.db.run('DELETE FROM fingerprints WHERE owner = ?', owner).changes;
  }

  purge(cutoff: number): number {
    return this.db.run('DELETE FROM fingerprints WHERE updated_at < ?', cutoff).changes;
  }
}

// ───────────────────────────── Efeitos "no máximo uma vez" ─────────────────────────────

export type EffectStatus = 'pending' | 'done';
export class EffectsStore {
  constructor(private readonly db: DB) {}

  get(owner: string, key: string): { status: EffectStatus; runId: string | null; result: unknown; updatedAt: number } | undefined {
    const r = this.db.get<{ status: EffectStatus; run_id: string | null; result: string | null; updated_at: number }>('SELECT status, run_id, result, updated_at FROM effects WHERE owner = ? AND key = ?', owner, key);
    return r ? { status: r.status, runId: r.run_id, result: parse(r.result, undefined), updatedAt: r.updated_at } : undefined;
  }

  /** Marca "vou executar" ANTES do efeito. Devolve false se outra execução já marcou (corrida). */
  begin(owner: string, key: string, runId: string, now = Date.now()): boolean {
    return this.db.run("INSERT OR IGNORE INTO effects (owner, key, status, run_id, created_at, updated_at) VALUES (?,?,'pending',?,?,?)", owner, key, runId, now, now).changes > 0;
  }

  done(owner: string, key: string, result: unknown, now = Date.now()): void {
    this.db.run("UPDATE effects SET status = 'done', result = ?, updated_at = ? WHERE owner = ? AND key = ?", result === undefined ? null : JSON.stringify(result), now, owner, key);
  }

  /** O efeito falhou de forma conhecida (não chegou a acontecer): libera para tentar de novo. */
  release(owner: string, key: string): void {
    this.db.run('DELETE FROM effects WHERE owner = ? AND key = ?', owner, key);
  }
}

// ───────────────────────────── Auditoria (quem fez o quê na interface) ─────────────────────────────

export interface AuditRow {
  id: number;
  ts: number;
  userId: number | null;
  username: string | null;
  ip: string | null;
  action: string;
  target: string | null;
  details: unknown;
}

export class AuditStore {
  constructor(private readonly db: DB) {}

  add(e: { userId?: number | null; username?: string | null; ip?: string | null; action: string; target?: string | null; details?: unknown; ts?: number }): void {
    this.db.run(
      'INSERT INTO audit_log (ts, user_id, username, ip, action, target, details) VALUES (?,?,?,?,?,?,?)',
      e.ts ?? Date.now(),
      e.userId ?? null,
      e.username ?? null,
      e.ip ?? null,
      e.action,
      e.target ?? null,
      e.details === undefined ? null : JSON.stringify(e.details),
    );
  }

  list(f: { limit?: number; beforeId?: number; action?: string; username?: string } = {}): AuditRow[] {
    const w: string[] = [];
    const p: Array<string | number> = [];
    if (f.beforeId) (w.push('id < ?'), p.push(f.beforeId));
    if (f.action) (w.push('action LIKE ?'), p.push(`${f.action}%`));
    if (f.username) (w.push('username = ?'), p.push(f.username));
    const rows = this.db.all<{ id: number; ts: number; user_id: number | null; username: string | null; ip: string | null; action: string; target: string | null; details: string | null }>(
      `SELECT * FROM audit_log ${w.length ? `WHERE ${w.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
      ...p,
      Math.min(Math.max(f.limit ?? 100, 1), 500),
    );
    return rows.map((r) => ({ id: r.id, ts: r.ts, userId: r.user_id, username: r.username, ip: r.ip, action: r.action, target: r.target, details: parse(r.details, null) }));
  }

  purge(cutoff: number): number {
    return this.db.run('DELETE FROM audit_log WHERE ts < ?', cutoff).changes;
  }
}

// ───────────────────────────── Retenção ─────────────────────────────

export function purgeOlderThan(db: DB, runs: RunsStore, inbox: InboxStore, days: number, now = Date.now()) {
  const cutoff = now - days * 86_400_000;
  const r = runs.purge(cutoff);
  const inboxRows = inbox.purge(cutoff);
  checkpoint(db);
  return { ...r, inbox: inboxRows, cutoff };
}

/** Igual a purgeOlderThan, mas devolve a vez ao event loop entre os lotes: webhooks e a interface não travam. */
export async function purgeOlderThanAsync(db: DB, runs: RunsStore, inbox: InboxStore, days: number, now = Date.now()) {
  const cutoff = now - days * 86_400_000;
  const g = runs.purgeBatches(cutoff);
  let r: IteratorResult<void, { runs: number; events: number; items: number }>;
  while (!(r = g.next()).done) await new Promise((x) => setImmediate(x));
  const inboxRows = inbox.purge(cutoff);
  checkpoint(db);
  return { ...r.value, inbox: inboxRows, cutoff };
}

function checkpoint(db: DB): void {
  try {
    db.exec('PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(2000);'); // devolve espaço ao disco
  } catch {
    /* manutenção é best-effort */
  }
}
