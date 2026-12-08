import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from './config.js';
import type { PainelUser } from './integrations/painel.js';
import type { Platform } from './platform/platform.js';
import type { EventLevel, ItemRow, ItemStatus, RunFilter, RunRow, RunStatus, TriggerType } from './platform/stores.js';
import { HttpFail, send } from './server-util.js';

const RUN_STATUSES: RunStatus[] = ['queued', 'running', 'ok', 'partial', 'ignored', 'failed', 'cancelled', 'interrupted'];
const TRIGGERS: TriggerType[] = ['webhook', 'schedule', 'manual', 'api'];

export interface ApiDeps {
  platform: Platform;
}

/** Fuso → deslocamento em segundos em relação ao UTC (para agrupar por dia). */
export function tzOffsetSeconds(tz: string, at = Date.now()): number {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  const sec = Math.floor(at / 1000) * 1000;
  return Math.round((Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!) - sec) / 1000);
}

/** Agrupa mensagens de erro parecidas (ids e números longos viram "<n>"). */
export function normalizeError(msg: string): string {
  return msg
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\d{4,}/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

const csvCell = (v: unknown): string => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // evita "injeção de fórmula" ao abrir no Excel
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/**
 * API usada pelo painel para mostrar as execuções. Autenticação: o mesmo login do painel (Supabase Auth),
 * enviado como `Authorization: Bearer <access_token>`. Não há usuários nem sessões no hub.
 */
export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, deps: ApiDeps): Promise<void> {
  const { platform } = deps;
  const { runs, registry, engine } = platform;
  const path = url.pathname.replace(/\/+$/, '');
  const method = req.method ?? 'GET';
  const q = url.searchParams;
  const num = (name: string, def: number, min = 0, max = 100_000) => {
    const v = q.get(name);
    if (v === null || v === '') return def;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new HttpFail(400, `${name} inválido`);
    return Math.min(Math.max(Math.trunc(n), min), max);
  };
  const optNum = (name: string) => (q.get(name) ? num(name, 0, 0, Number.MAX_SAFE_INTEGER) : undefined); // datas em ms passam de 100 mil

  const user = await authenticate(req, platform);

  const summary = (r: RunRow) => ({
    id: r.id,
    automationId: r.automationId,
    automationName: registry.get(r.automationId)?.name ?? r.automationId,
    /** conta_id do painel */
    scope: r.scope,
    painelAutomationId: (r.input as { automation_id?: string } | null)?.automation_id ?? null,
    trigger: r.trigger,
    status: r.status,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    durationMs: r.startedAt && r.finishedAt ? r.finishedAt - r.startedAt : null,
    itemsOk: r.itemsOk,
    itemsFailed: r.itemsFailed,
    itemsSkipped: r.itemsSkipped,
    error: r.error,
    progress: r.progress,
  });
  const mustRun = (id: string): RunRow => runs.get(id) ?? (() => { throw new HttpFail(404, 'Execução não encontrada'); })();

  if (method === 'GET' && path === '/api/me') return send(res, 200, { user, timezone: config.appTimezone, retentionDays: platform.retentionDays });

  // ───────── visão geral ─────────
  if (method === 'GET' && path === '/api/overview') {
    const now = Date.now();
    const DAY = 86_400_000;
    const totals = { '24h': runs.statusCounts(now - DAY), '7d': runs.statusCounts(now - 7 * DAY), '30d': runs.statusCounts(now - 30 * DAY) };
    const off = tzOffsetSeconds(config.appTimezone, now);
    const dayOf = (t: number) => new Date(t + off * 1000).toISOString().slice(0, 10);
    const daily = Array.from({ length: 30 }, (_, i) => ({ day: dayOf(now - (29 - i) * DAY), ok: 0, partial: 0, failed: 0, other: 0 }));
    for (const r of runs.dailyCounts(now - 30 * DAY, off)) {
      const d = daily.find((x) => x.day === r.day);
      if (!d) continue;
      if (r.status === 'ok' || r.status === 'partial' || r.status === 'failed') d[r.status] += r.n;
      else if (r.status !== 'ignored') d.other += r.n;
    }
    const automations = registry.list().map((def) => {
      const last = runs.lastRun({ automationId: def.id });
      const c7 = runs.statusCounts(now - 7 * DAY, def.id);
      const decided = (c7.ok ?? 0) + (c7.partial ?? 0) + (c7.failed ?? 0);
      return { id: def.id, name: def.name, lastRun: last ? summary(last) : null, successRate7d: decided ? (c7.ok ?? 0) / decided : null, runs7d: decided };
    });
    return send(res, 200, {
      now,
      totals,
      daily,
      running: runs.list({ status: ['running', 'queued'], limit: 20 }).map(summary),
      attention: runs.list({ status: ['failed', 'partial', 'interrupted'], since: now - DAY, limit: 8 }).map(summary),
      automations,
    });
  }

  // ───────── automações do hub (o que existe para cadastrar no painel) ─────────
  if (method === 'GET' && path === '/api/automations') {
    return send(res, 200, {
      items: registry.list().map((d) => ({
        id: d.id,
        name: d.name,
        description: d.description ?? null,
        version: d.version,
        webhooks: (d.webhooks ?? []).map((w) => `/webhook/${w.path}`),
        lastRun: (() => { const r = runs.lastRun({ automationId: d.id }); return r ? summary(r) : null; })(),
      })),
    });
  }

  // ───────── execuções ─────────
  if (method === 'GET' && path === '/api/runs') {
    const statuses = (q.get('status') ?? '').split(',').filter(Boolean) as RunStatus[];
    if (statuses.some((s) => !RUN_STATUSES.includes(s))) throw new HttpFail(400, 'status inválido');
    const trigger = (q.get('trigger') ?? undefined) as TriggerType | undefined;
    if (trigger && !TRIGGERS.includes(trigger)) throw new HttpFail(400, 'trigger inválido');
    const filter: RunFilter = {
      automationId: q.get('automation') ?? undefined,
      scope: q.get('scope') ?? undefined,
      status: statuses.length ? statuses : undefined,
      trigger,
      since: optNum('since'),
      until: optNum('until'),
      hideIgnored: q.get('hideIgnored') === '1',
    };
    const limit = num('limit', 50, 1, 200);
    const offset = num('offset', 0);
    return send(res, 200, { items: runs.list({ ...filter, limit, offset }).map(summary), total: runs.count(filter), limit, offset });
  }
  const rm = /^\/api\/runs\/([^/]+)(?:\/(events|items|items\.csv|errors|cancel))?$/.exec(path);
  if (rm) {
    const run = mustRun(decodeURIComponent(rm[1]!));
    const sub = rm[2];
    if (!sub && method === 'GET') {
      const def = registry.get(run.automationId);
      return send(res, 200, { ...summary(run), automationName: def?.name ?? run.automationId, automationVersion: run.automationVersion, input: run.input, result: run.summary, parentRunId: run.parentRunId, eventCounts: runs.eventCounts(run.id), live: engine.isRunning(run.id) });
    }
    if (sub === 'events' && method === 'GET') {
      const level = (q.get('level') ?? undefined) as EventLevel | undefined;
      const items = runs.events(run.id, { afterId: num('after', 0), limit: num('limit', 1000, 1, 5000), level, kind: (q.get('kind') ?? undefined) as 'http' | undefined, q: q.get('q') ?? undefined });
      return send(res, 200, { items, lastId: items.length ? items[items.length - 1]!.id : num('after', 0) });
    }
    if (sub === 'items' && method === 'GET') {
      const status = (q.get('status') ?? undefined) as ItemStatus | undefined;
      const items = runs.items(run.id, { status, afterId: num('after', 0), limit: num('limit', 500, 1, 5000), q: q.get('q') ?? undefined });
      return send(res, 200, { items, lastId: items.length ? items[items.length - 1]!.id : num('after', 0) });
    }
    if (sub === 'items.csv' && method === 'GET') {
      const status = (q.get('status') ?? undefined) as ItemStatus | undefined;
      const rows: ItemRow[] = runs.items(run.id, { status, limit: 20000 });
      const csv = '﻿chave;status;nome;detalhe;erro;quando\r\n' + rows.map((r) => [r.key, r.status, r.label, r.detail, r.error, new Date(r.ts).toISOString()].map(csvCell).join(';')).join('\r\n');
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="execucao-${run.id.slice(0, 8)}${status ? '-' + status : ''}.csv"`, 'cache-control': 'no-store' });
      return void res.end(csv);
    }
    if (sub === 'errors' && method === 'GET') {
      type Group = { source: 'item' | 'event'; message: string; count: number; samples: Array<{ key?: string; label?: string | null; eventId?: number }>; firstAt: number; lastAt: number };
      const groups = new Map<string, Group>();
      const add = (source: Group['source'], raw: string, sample: Group['samples'][number], ts: number) => {
        const message = normalizeError(raw);
        const k = `${source}|${message}`;
        const g = groups.get(k) ?? { source, message, count: 0, samples: [], firstAt: ts, lastAt: ts };
        g.count++;
        g.firstAt = Math.min(g.firstAt, ts);
        g.lastAt = Math.max(g.lastAt, ts);
        if (g.samples.length < 5) g.samples.push(sample);
        groups.set(k, g);
      };
      for (const i of runs.items(run.id, { status: 'failed', limit: 20000 })) add('item', i.error ?? '(sem mensagem)', { key: i.key, label: i.label }, i.ts);
      for (const e of runs.events(run.id, { level: 'error', limit: 2000 })) add('event', e.message, { eventId: e.id }, e.ts);
      return send(res, 200, { items: [...groups.values()].sort((a, b) => b.count - a.count) });
    }
    if (sub === 'cancel' && method === 'POST') return send(res, 200, { cancelled: engine.cancel(run.id) });
  }

  // ───────── busca global ─────────
  if (method === 'GET' && path === '/api/search') {
    const text = (q.get('q') ?? '').trim();
    if (text.length < 2) throw new HttpFail(400, 'Digite ao menos 2 caracteres');
    const common = { automationId: q.get('automation') ?? undefined, since: optNum('since'), limit: num('limit', 100, 1, 500) };
    const withRun = <T extends { runId: string }>(rows: T[]) => rows.map((r) => { const run = runs.get(r.runId); return { ...r, runStatus: run?.status ?? null, scope: run?.scope ?? null, runAt: run?.createdAt ?? null }; });
    if (q.get('in') === 'items') return send(res, 200, { items: withRun(runs.searchItems(text, common)) });
    return send(res, 200, { items: withRun(runs.searchEvents(text, { ...common, level: (q.get('level') ?? undefined) as EventLevel | undefined })) });
  }

  throw new HttpFail(404, 'Rota da API não encontrada');
}

async function authenticate(req: IncomingMessage, platform: Platform): Promise<PainelUser> {
  if (!platform.painel) throw new HttpFail(503, 'O hub não está ligado ao Supabase do painel (PAINEL_SUPABASE_URL e PAINEL_SUPABASE_SERVICE_KEY)');
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''));
  if (!m) throw new HttpFail(401, 'Faça login no painel');
  let user: PainelUser | null;
  try {
    user = await platform.painel.verifyUser(m[1]!.trim());
  } catch {
    throw new HttpFail(503, 'Não foi possível confirmar o login no Supabase do painel. Tente de novo.');
  }
  if (!user) throw new HttpFail(401, 'Sessão expirada: faça login de novo');
  return user;
}
