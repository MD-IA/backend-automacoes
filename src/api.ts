import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { config } from './config.js';
import { slugify, uniqueId, validateInstanceInput } from './platform/admin.js';
import { atLeast, LoginLimiter, type Role, type Session } from './platform/auth.js';
import { assertAllowedCrmUrl } from './integrations/infinitecrm.js';
import { maskDigits, maskName } from './util/mask.js';
import { ValidationError, type AutomationDef } from './platform/automation.js';
import { ConflictError } from './platform/engine.js';
import type { Platform } from './platform/platform.js';
import type { EventLevel, Instance, ItemRow, ItemStatus, RunFilter, RunRow, RunStatus, TriggerType } from './platform/stores.js';
import { clientIp, HttpFail, isHttps, parseCookies, readJson, safeEqual, send } from './server-util.js';

// Em HTTPS o cookie usa o prefixo __Host- (o navegador garante: Secure, Path=/ e sem Domain, ou seja,
// um subdomínio comprometido não consegue plantar/sobrescrever a sessão). Em HTTP (dev) fica "sid".
const COOKIE = 'sid';
const COOKIE_HOST = '__Host-sid';
const COOKIE_MAX_AGE = 7 * 86400;
const cookieName = (req: IncomingMessage) => (isHttps(req) ? COOKIE_HOST : COOKIE);
const setCookie = (req: IncomingMessage, token: string) => `${cookieName(req)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE}${isHttps(req) ? '; Secure' : ''}`;
const clearCookie = (req: IncomingMessage) => `${cookieName(req)}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isHttps(req) ? '; Secure' : ''}`;

/** Esconde dados pessoais para o perfil "viewer": telefone/CPF com só os últimos dígitos, nome com iniciais. */
const maskFree = (v: string | null | undefined) => (v ? v.replace(/\d[\d\s().-]{5,}\d/g, (m) => maskDigits(m, 2)) : v ?? null);
const maskItem = <T extends { label?: string | null; detail?: string | null; error?: string | null }>(i: T): T => ({ ...i, label: i.label ? maskName(i.label) : i.label, detail: maskFree(i.detail), error: maskFree(i.error) });
const RUN_STATUSES: RunStatus[] = ['queued', 'running', 'ok', 'partial', 'ignored', 'failed', 'cancelled', 'interrupted'];
const TRIGGERS: TriggerType[] = ['webhook', 'schedule', 'manual', 'inbox', 'api'];

export interface ApiDeps {
  platform: Platform;
  limiter: LoginLimiter;
}

type Body = Record<string, unknown>;
const obj = (v: unknown, what = 'Corpo'): Body => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Body;
  throw new HttpFail(400, `${what} precisa ser um objeto JSON`);
};
const str = (v: unknown, name: string, { required = false, max = 200 } = {}): string | undefined => {
  if (v === undefined || v === null || v === '') {
    if (required) throw new HttpFail(400, `${name} é obrigatório`);
    return undefined;
  }
  if (typeof v !== 'string') throw new HttpFail(400, `${name} precisa ser texto`);
  if (v.length > max) throw new HttpFail(400, `${name} é longo demais`);
  return v.trim();
};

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

function schemaOf(schema: z.ZodType | undefined, secrets: string[] = []): unknown {
  if (!schema) return null;
  try {
    const js = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }) as Record<string, unknown> & { properties?: Record<string, Record<string, unknown>> };
    delete js.$schema;
    for (const k of secrets) if (js.properties?.[k]) js.properties[k]['x-secret'] = true;
    return js;
  } catch {
    return null;
  }
}

export async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL, deps: ApiDeps): Promise<void> {
  const { platform, limiter } = deps;
  const { auth, runs, instances, connections, registry, engine, inbox, audit } = platform;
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

  // ───────── públicas ─────────
  if (method === 'GET' && path === '/api/status') return send(res, 200, { hasUsers: auth.hasUsers() });

  const ip = clientIp(req);
  // Mesmo antes do login: pedido de outro site (formulário, iframe sandbox com Origin: null) não passa
  if (method !== 'GET' && method !== 'HEAD') assertSameOrigin(req);

  if (method === 'POST' && path === '/api/login') {
    const b = obj(await readJson(req, 10_000));
    const username = str(b.username, 'Usuário', { required: true, max: 64 })!;
    const password = typeof b.password === 'string' ? b.password : '';
    const code = typeof b.code === 'string' && b.code.trim() ? b.code.trim().slice(0, 12) : undefined;
    if (!password) throw new HttpFail(400, 'Senha é obrigatória');
    const wait = limiter.retryAfter(ip, username);
    if (wait > 0) throw new HttpFail(429, wait >= 60 ? `Muitas tentativas. Tente de novo em ${Math.ceil(wait / 60)} min.` : `Muitas tentativas. Tente de novo em ${wait} s.`, { retryAfter: wait });
    if (!auth.hasUsers()) throw new HttpFail(409, 'Nenhum usuário cadastrado. Crie o primeiro na VPS: ctl user:add --username=seu-usuario', { setup: true });
    const r = await auth.login(username, password, code);
    if (!r.ok) {
      // Senha certa e sem código ainda: só pede o código (não conta como erro)
      if (r.mfaRequired && !code) throw new HttpFail(401, 'Digite o código do aplicativo autenticador', { mfaRequired: true });
      limiter.fail(ip, username);
      audit.add({ username, ip, action: 'login.falha', details: r.mfaRequired ? { motivo: 'código MFA inválido' } : undefined });
      throw new HttpFail(401, r.mfaRequired ? 'Código inválido ou já usado' : 'Usuário ou senha inválidos', r.mfaRequired ? { mfaRequired: true } : undefined);
    }
    const user = r.user;
    limiter.success(ip, username);
    const s = auth.createSession(user.id, { ip, userAgent: String(req.headers['user-agent'] ?? '') });
    audit.add({ userId: user.id, username: user.username, ip, action: 'login' });
    return send(res, 200, { user: userView(user), csrf: s.csrf }, { 'set-cookie': setCookie(req, s.token) });
  }

  // ───────── autenticação ─────────
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[COOKIE_HOST] ?? cookies[COOKIE];
  const session: Session | null = auth.getSession(token);
  if (!session) throw new HttpFail(401, 'Sessão expirada ou ausente');
  if (method !== 'GET' && method !== 'HEAD') {
    if (!safeEqual(String(req.headers['x-csrf-token'] ?? ''), session.csrf)) throw new HttpFail(403, 'Token CSRF inválido');
  }
  const user = session.user;
  const role: Role = user.role;
  const viewer = role === 'viewer';
  /** Exige um perfil mínimo para a rota. */
  const need = (min: Role) => {
    if (!atLeast(role, min)) throw new HttpFail(403, min === 'admin' ? 'Só administradores podem fazer isso' : 'Seu perfil é só de leitura');
  };
  if (method !== 'GET' && method !== 'HEAD' && path !== '/api/logout' && path !== '/api/me/password') need('operator');
  const log = (action: string, target?: string, details?: unknown) => audit.add({ userId: user.id, username: user.username, ip, action, target, details });

  const instanceName = new Map<string, string>();
  const nameOfInstance = (id: string | null) => {
    if (!id) return null;
    if (!instanceName.has(id)) instanceName.set(id, instances.get(id)?.name ?? id);
    return instanceName.get(id)!;
  };
  const summary = (r: RunRow) => ({
    id: r.id,
    automationId: r.automationId,
    automationName: registry.get(r.automationId)?.name ?? r.automationId,
    instanceId: r.instanceId,
    instanceName: nameOfInstance(r.instanceId),
    scope: r.scope,
    trigger: r.trigger,
    status: r.status,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    durationMs: r.startedAt && r.finishedAt ? r.finishedAt - r.startedAt : null,
    itemsOk: r.itemsOk,
    itemsFailed: r.itemsFailed,
    itemsSkipped: r.itemsSkipped,
    error: viewer ? maskFree(r.error) : r.error,
    progress: r.progress,
  });
  const instanceView = (i: Instance) => {
    const def = registry.get(i.automationId);
    const last = runs.lastRun({ instanceId: i.id });
    return {
      id: i.id,
      automationId: i.automationId,
      automationName: def?.name ?? i.automationId,
      name: i.name,
      scope: i.scope,
      enabled: i.enabled,
      config: i.config,
      connections: i.connections,
      scheduleCron: i.scheduleCron,
      scheduleTz: i.scheduleTz,
      nextRunAt: i.enabled && i.scheduleCron ? i.nextRunAt : null,
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
      lastRun: last ? summary(last) : null,
      inbound: !!def?.triggers?.inbound,
      // O token do webhook é uma credencial: só o admin vê
      webhookPath: def?.triggers?.inbound && role === 'admin' ? `/hooks/${i.id}/${i.webhookToken}` : null,
      webhookToken: def?.triggers?.inbound && role === 'admin' ? i.webhookToken : null,
    };
  };
  const mustRun = (id: string): RunRow => runs.get(id) ?? (() => { throw new HttpFail(404, 'Execução não encontrada'); })();
  const mustInstance = (id: string): Instance => instances.get(id) ?? (() => { throw new HttpFail(404, 'Instância não encontrada'); })();
  const mustDef = (id: string): AutomationDef => registry.get(id) ?? (() => { throw new HttpFail(400, `Automação "${id}" não existe`); })();
  const guard = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof ValidationError) throw new HttpFail(400, e.message);
      throw e;
    }
  };

  // ───────── sessão ─────────
  if (method === 'GET' && path === '/api/me') return send(res, 200, { user: userView(user), csrf: session.csrf, timezone: config.appTimezone, retentionDays: platform.retentionDays });
  if (method === 'POST' && path === '/api/logout') {
    auth.destroySession(token);
    log('logout');
    return send(res, 200, { ok: true }, { 'set-cookie': clearCookie(req) });
  }
  if (method === 'POST' && path === '/api/me/password') {
    const b = obj(await readJson(req, 10_000));
    const wait = limiter.retryAfter(ip, user.username);
    if (wait > 0) throw new HttpFail(429, 'Muitas tentativas. Tente de novo mais tarde.', { retryAfter: wait });
    const ok = typeof b.current === 'string' && (await auth.checkPassword(user.id, b.current));
    if (!ok) {
      limiter.fail(ip, user.username); // senão a tela de troca de senha vira um oráculo sem limite
      throw new HttpFail(400, 'Senha atual incorreta');
    }
    try {
      await auth.setPassword(user.id, String(b.next ?? ''));
    } catch (e) {
      throw new HttpFail(400, e instanceof Error ? e.message : 'Senha inválida');
    }
    log('senha.trocada');
    const s = auth.createSession(user.id, { ip, userAgent: String(req.headers['user-agent'] ?? '') }); // a troca derruba as outras sessões
    return send(res, 200, { ok: true, csrf: s.csrf }, { 'set-cookie': setCookie(req, s.token) });
  }

  // ───────── auditoria ─────────
  if (method === 'GET' && path === '/api/audit') {
    need('admin');
    const items = audit.list({ limit: num('limit', 100, 1, 500), beforeId: optNum('before'), action: q.get('action') ?? undefined, username: q.get('user') ?? undefined });
    return send(res, 200, { items, nextBefore: items.length ? items[items.length - 1]!.id : null });
  }

  // ───────── painel ─────────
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
      const insts = instances.list({ automationId: def.id });
      const next = insts.filter((i) => i.enabled && i.scheduleCron && i.nextRunAt).map((i) => i.nextRunAt!);
      return {
        id: def.id,
        name: def.name,
        lastRun: last ? summary(last) : null,
        successRate7d: decided ? (c7.ok ?? 0) / decided : null,
        runs7d: decided,
        instances: { total: insts.length, enabled: insts.filter((i) => i.enabled).length },
        nextRunAt: next.length ? Math.min(...next) : null,
      };
    });
    return send(res, 200, {
      now,
      totals,
      daily,
      running: runs.list({ status: ['running', 'queued'], limit: 20 }).map(summary),
      attention: runs.list({ status: ['failed', 'partial', 'interrupted'], since: now - DAY, limit: 8 }).map(summary),
      automations,
      inbox: inbox.counts(now - DAY),
    });
  }

  // ───────── automações ─────────
  if (method === 'GET' && path === '/api/automations') {
    return send(res, 200, {
      items: registry.list().map((d) => ({
        id: d.id,
        name: d.name,
        description: d.description ?? null,
        version: d.version,
        inputSchema: schemaOf(d.input, d.secretInputs),
        configSchema: schemaOf(d.config),
        connections: d.connections ?? {},
        triggers: { schedule: !!d.triggers?.schedule, inbound: !!d.triggers?.inbound, webhooks: (d.triggers?.webhooks ?? []).map((w) => w.path) },
        instances: instances.list({ automationId: d.id }).length,
        lastRun: (() => { const r = runs.lastRun({ automationId: d.id }); return r ? summary(r) : null; })(),
      })),
    });
  }

  // ───────── instâncias ─────────
  if (path === '/api/instances') {
    if (method === 'GET') return send(res, 200, { items: instances.list({ automationId: q.get('automation') ?? undefined }).map(instanceView) });
    if (method === 'POST') {
      need('admin');
      const b = obj(await readJson(req));
      const def = mustDef(str(b.automationId, 'automationId', { required: true })!);
      const name = str(b.name, 'Nome', { required: true, max: 120 })!;
      const id = str(b.id, 'id', { max: 63 }) ?? uniqueId(slugify(name), (x) => !!instances.get(x));
      if (instances.get(id)) throw new HttpFail(409, `Já existe uma instância com o id "${id}"`);
      const cfg = b.config === undefined ? {} : obj(b.config, 'config');
      const conns = b.connections === undefined ? {} : (obj(b.connections, 'connections') as Record<string, string>);
      const cron = str(b.scheduleCron, 'scheduleCron');
      const tz = str(b.scheduleTz, 'scheduleTz') ?? config.appTimezone;
      guard(() => validateInstanceInput(platform, def, { config: cfg, connections: conns, scheduleCron: cron, scheduleTz: tz }));
      try {
        const inst = instances.create({ id, automationId: def.id, name, scope: str(b.scope, 'scope', { max: 80 }), config: cfg, connections: conns, scheduleCron: cron, scheduleTz: tz, enabled: b.enabled === true });
        log('instancia.criada', inst.id, { automacao: def.id, agendamento: cron ?? null, conexoes: conns });
        return send(res, 201, instanceView(inst));
      } catch (e) {
        throw new HttpFail(400, e instanceof Error ? e.message : 'Instância inválida');
      }
    }
  }
  const im = /^\/api\/instances\/([^/]+)(?:\/(enable|disable|rotate-token|run))?$/.exec(path);
  if (im) {
    const id = decodeURIComponent(im[1]!);
    const action = im[2];
    const inst = mustInstance(id);
    const def = mustDef(inst.automationId);
    if (!action && method === 'GET') return send(res, 200, instanceView(inst));
    if (!action && method === 'PATCH') {
      need('admin');
      const b = obj(await readJson(req));
      const patch: Parameters<typeof instances.update>[1] = {};
      if (b.name !== undefined) patch.name = str(b.name, 'Nome', { required: true, max: 120 })!;
      if (b.scope !== undefined) patch.scope = str(b.scope, 'scope', { max: 80 }) ?? null;
      if (b.config !== undefined) patch.config = obj(b.config, 'config');
      if (b.connections !== undefined) patch.connections = obj(b.connections, 'connections') as Record<string, string>;
      if (b.scheduleTz !== undefined) patch.scheduleTz = str(b.scheduleTz, 'scheduleTz', { required: true })!;
      if (b.scheduleCron !== undefined) patch.scheduleCron = str(b.scheduleCron, 'scheduleCron') ?? null;
      if (b.enabled !== undefined) patch.enabled = b.enabled === true;
      const merged = { config: patch.config ?? inst.config, connections: patch.connections ?? inst.connections, scheduleCron: patch.scheduleCron === undefined ? inst.scheduleCron : patch.scheduleCron, scheduleTz: patch.scheduleTz ?? inst.scheduleTz };
      guard(() => validateInstanceInput(platform, def, merged));
      const updated = instances.update(id, patch);
      log('instancia.alterada', id, { campos: Object.keys(patch) });
      return send(res, 200, instanceView(updated));
    }
    if (!action && method === 'DELETE') {
      need('admin');
      instances.delete(id);
      log('instancia.apagada', id);
      return send(res, 200, { ok: true });
    }
    if ((action === 'enable' || action === 'disable') && method === 'POST') {
      const r = instanceView(instances.setEnabled(id, action === 'enable'));
      log(action === 'enable' ? 'instancia.ligada' : 'instancia.desligada', id);
      return send(res, 200, r);
    }
    if (action === 'rotate-token' && method === 'POST') {
      need('admin');
      const r = instanceView(instances.rotateToken(id));
      log('instancia.token-trocado', id);
      return send(res, 200, r);
    }
    if (action === 'run' && method === 'POST') {
      const b = obj(await readJson(req));
      try {
        const input = b.input === undefined ? {} : obj(b.input, 'input');
        const { run } = engine.start({ automationId: inst.automationId, instanceId: id, trigger: 'manual', input });
        log('execucao.disparada', run.id, { instancia: id, campos: Object.keys(input) });
        return send(res, 202, { runId: run.id });
      } catch (e) {
        if (e instanceof ConflictError) throw new HttpFail(409, 'Já existe uma execução em andamento desta instância', { runId: e.runId });
        if (e instanceof ValidationError) throw new HttpFail(400, e.message);
        throw e;
      }
    }
  }

  // ───────── conexões ─────────
  if (path === '/api/connections') {
    if (method === 'GET') return send(res, 200, { items: connections.list().map((c) => ({ ...c, usedBy: connections.usedBy(c.id) })), keyConfigured: connections.hasKey });
    if (method === 'POST') {
      need('admin');
      const b = obj(await readJson(req));
      const name = str(b.name, 'Nome', { required: true, max: 120 })!;
      const system = str(b.system, 'Sistema', { required: true, max: 40 })!.toLowerCase();
      const id = str(b.id, 'id', { max: 63 }) ?? uniqueId(slugify(`${system}-${name}`), (x) => !!connections.getPublic(x));
      const secrets = cleanSecrets(b.secrets);
      if (!Object.keys(secrets).length) throw new HttpFail(400, 'Informe ao menos um segredo (ex.: token)');
      const cfg = b.config === undefined ? {} : obj(b.config, 'config');
      checkConnectionConfig(system, cfg);
      try {
        const created = connections.create({ id, system, name, secrets, config: cfg });
        log('conexao.criada', id, { sistema: system, segredos: Object.keys(secrets) });
        return send(res, 201, created);
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Conexão inválida';
        throw new HttpFail(/APP_SECRET_KEY/.test(msg) ? 503 : /UNIQUE|constraint/i.test(msg) ? 409 : 400, /UNIQUE|constraint/i.test(msg) ? `Já existe uma conexão com o id "${id}"` : msg);
      }
    }
  }
  const cm = /^\/api\/connections\/([^/]+)$/.exec(path);
  if (cm) {
    const id = decodeURIComponent(cm[1]!);
    if (!connections.getPublic(id)) throw new HttpFail(404, 'Conexão não encontrada');
    need('admin');
    if (method === 'PATCH') {
      const b = obj(await readJson(req));
      const secrets = b.secrets === undefined ? undefined : cleanSecrets(b.secrets);
      const cfg = b.config === undefined ? undefined : obj(b.config, 'config');
      if (cfg) checkConnectionConfig(connections.getPublic(id)!.system, cfg);
      const updated = connections.update(id, { name: b.name === undefined ? undefined : str(b.name, 'Nome', { required: true, max: 120 }), secrets, config: cfg });
      log('conexao.alterada', id, { segredosTrocados: secrets ? Object.keys(secrets) : [], configAlterada: !!cfg });
      return send(res, 200, updated);
    }
    if (method === 'DELETE') {
      try {
        connections.delete(id);
        log('conexao.apagada', id);
        return send(res, 200, { ok: true });
      } catch (e) {
        throw new HttpFail(409, e instanceof Error ? e.message : 'Conexão em uso');
      }
    }
  }

  // ───────── execuções ─────────
  if (method === 'GET' && path === '/api/runs') {
    const statuses = (q.get('status') ?? '').split(',').filter(Boolean) as RunStatus[];
    if (statuses.some((s) => !RUN_STATUSES.includes(s))) throw new HttpFail(400, 'status inválido');
    const trigger = (q.get('trigger') ?? undefined) as TriggerType | undefined;
    if (trigger && !TRIGGERS.includes(trigger)) throw new HttpFail(400, 'trigger inválido');
    const filter: RunFilter = {
      automationId: q.get('automation') ?? undefined,
      instanceId: q.get('instance') ?? undefined,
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
      return send(res, 200, { ...summary(run), automationVersion: run.automationVersion, input: viewer ? null : run.input, result: run.summary, parentRunId: run.parentRunId, eventCounts: runs.eventCounts(run.id), inbound: !!def?.triggers?.inbound, live: engine.isRunning(run.id) || run.status === 'running' });
    }
    if (sub === 'events' && method === 'GET') {
      const level = (q.get('level') ?? undefined) as EventLevel | undefined;
      const raw = runs.events(run.id, { afterId: num('after', 0), limit: num('limit', 1000, 1, 5000), level, kind: (q.get('kind') ?? undefined) as 'http' | undefined, q: q.get('q') ?? undefined });
      const items = viewer ? raw.map((e) => ({ ...e, message: maskFree(e.message)!, data: null })) : raw;
      return send(res, 200, { items, lastId: items.length ? items[items.length - 1]!.id : num('after', 0) });
    }
    if (sub === 'items' && method === 'GET') {
      const status = (q.get('status') ?? undefined) as ItemStatus | undefined;
      const raw = runs.items(run.id, { status, afterId: num('after', 0), limit: num('limit', 500, 1, 5000), q: q.get('q') ?? undefined });
      const items = viewer ? raw.map(maskItem) : raw;
      return send(res, 200, { items, lastId: items.length ? items[items.length - 1]!.id : num('after', 0) });
    }
    if (sub === 'items.csv' && method === 'GET') {
      // Exportar a lista de pacientes é tratamento de dado pessoal: fica registrado (e o viewer recebe mascarado)
      const status = (q.get('status') ?? undefined) as ItemStatus | undefined;
      log('execucao.csv-exportado', run.id, { status: status ?? 'todos', mascarado: viewer });
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="execucao-${run.id.slice(0, 8)}${status ? '-' + status : ''}.csv"`, 'cache-control': 'no-store' });
      // Em fluxo: 100 mil linhas não viram uma string gigante na memória (nem travam o event loop)
      const line = (r: ItemRow) => [r.key, r.status, r.label, r.detail, r.error, new Date(r.ts).toISOString()].map(csvCell).join(';') + '\r\n';
      res.write('\uFEFFchave;status;nome;detalhe;erro;quando\r\n');
      let n = 0;
      let buf = '';
      for (const r of runs.iterateItems(run.id, status)) {
        buf += line(viewer ? maskItem(r) : r);
        if (++n % 500 === 0) {
          const flushed = res.write(buf);
          buf = '';
          if (res.destroyed) return;
          await (flushed ? new Promise((x) => setImmediate(x)) : new Promise((x) => res.once('drain', x)));
        }
      }
      return void res.end(buf);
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
      // O agrupamento pesado (por mensagem exata) é feito no SQL; aqui só juntamos as parecidas
      for (const g of runs.failedItemGroups(run.id)) {
        const message = normalizeError(g.error);
        const k = `item|${message}`;
        const cur = groups.get(k) ?? { source: 'item' as const, message, count: 0, samples: [], firstAt: g.firstAt, lastAt: g.lastAt };
        cur.count += g.n;
        cur.firstAt = Math.min(cur.firstAt, g.firstAt);
        cur.lastAt = Math.max(cur.lastAt, g.lastAt);
        for (const smp of g.samples) if (cur.samples.length < 5) cur.samples.push({ key: smp.key, label: viewer && smp.label ? maskName(smp.label) : smp.label });
        groups.set(k, cur);
      }
      for (const e of runs.events(run.id, { level: 'error', limit: 2000 })) add('event', viewer ? maskFree(e.message)! : e.message, { eventId: e.id }, e.ts);
      return send(res, 200, { items: [...groups.values()].sort((a, b) => b.count - a.count) });
    }
    if (sub === 'cancel' && method === 'POST') {
      const where = engine.requestCancel(run.id);
      log('execucao.cancelada', run.id, { onde: where || 'já terminada' });
      return send(res, 200, { cancelled: where !== false, where: where || null });
    }
  }

  // ───────── busca global ─────────
  if (method === 'GET' && path === '/api/search') {
    const text = (q.get('q') ?? '').trim();
    if (text.length < 2) throw new HttpFail(400, 'Digite ao menos 2 caracteres');
    const common = { automationId: q.get('automation') ?? undefined, since: optNum('since'), limit: num('limit', 100, 1, 500) };
    const withRun = <T extends { runId: string }>(rows: T[]) => rows.map((r) => { const run = runs.get(r.runId); return { ...r, runStatus: run?.status ?? null, scope: run?.scope ?? null, runAt: run?.createdAt ?? null }; });
    if (q.get('in') === 'items') {
      const items = withRun(runs.searchItems(text, common));
      return send(res, 200, { items: viewer ? items.map(maskItem) : items });
    }
    const events = withRun(runs.searchEvents(text, { ...common, level: (q.get('level') ?? undefined) as EventLevel | undefined }));
    return send(res, 200, { items: viewer ? events.map((e) => ({ ...e, message: maskFree(e.message)!, data: null })) : events });
  }

  // ───────── entrada (webhooks recebidos) ─────────
  if (method === 'GET' && path === '/api/inbox') {
    const f = { instanceId: q.get('instance') ?? undefined, status: (q.get('status') ?? undefined) as 'pending' | undefined };
    const limit = num('limit', 50, 1, 200);
    const items = inbox.list({ ...f, limit, offset: num('offset', 0) }).map((r) => {
      const raw = JSON.stringify(r.payload ?? null);
      return { ...r, payload: undefined, payloadPreview: viewer ? '(restrito ao perfil operador)' : raw.length > 300 ? raw.slice(0, 300) + '…' : raw, instanceName: nameOfInstance(r.instanceId) };
    });
    return send(res, 200, { items, total: inbox.count(f), limit });
  }
  const ibm = /^\/api\/inbox\/(\d+)$/.exec(path);
  if (ibm && method === 'GET') {
    const row = inbox.get(Number(ibm[1]));
    if (!row) throw new HttpFail(404, 'Entrada não encontrada');
    return send(res, 200, { ...row, payload: viewer ? null : row.payload, instanceName: nameOfInstance(row.instanceId) });
  }

  throw new HttpFail(404, 'Rota da API não encontrada');
}

const userView = (u: { id: number; username: string; role: Role; mfa: boolean }) => ({ id: u.id, username: u.username, role: u.role, mfa: u.mfa });

/**
 * Bloqueia pedido que alteram algo vindos de outro site. `Origin: null` (iframe sandbox, redirecionamentos)
 * e Sec-Fetch-Site: cross-site são recusados; navegadores antigos sem esses headers ainda passam pelo CSRF token.
 */
function assertSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (origin === 'null') throw new HttpFail(403, 'Origem não permitida');
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      throw new HttpFail(403, 'Origem não permitida');
    }
    if (host !== req.headers.host) throw new HttpFail(403, 'Origem não permitida');
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpFail(403, 'Origem não permitida');
}

/** A URL do CRM fica guardada na Conexão e recebe o token: só hosts do CRM (CRM_ALLOWED_HOSTS). */
function checkConnectionConfig(system: string, cfg: Record<string, unknown>): void {
  if (system !== 'infinitecrm' || cfg.baseUrl === undefined || cfg.baseUrl === '') return;
  if (typeof cfg.baseUrl !== 'string') throw new HttpFail(400, 'baseUrl precisa ser texto');
  try {
    assertAllowedCrmUrl(cfg.baseUrl, config.crmAllowedHosts);
  } catch (e) {
    throw new HttpFail(400, e instanceof Error ? e.message : 'baseUrl inválida');
  }
}

function cleanSecrets(v: unknown): Record<string, string> {
  if (v === undefined || v === null) return {};
  const o = obj(v, 'secrets');
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(o)) {
    if (!/^[a-zA-Z0-9_.-]{1,40}$/.test(k)) throw new HttpFail(400, `Nome de segredo inválido: "${k}"`);
    if (typeof val !== 'string') throw new HttpFail(400, `Segredo "${k}" precisa ser texto`);
    if (val.trim() !== '') out[k] = val.trim(); // vazio = "não alterar"
  }
  return out;
}
