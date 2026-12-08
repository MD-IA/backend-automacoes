import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { z } from 'zod';
import { normalizeError, tzOffsetSeconds } from '../src/api.js';
import { silentLogger } from '../src/logger.js';
import { defineAutomation } from '../src/platform/automation.js';
import { createPlatform, type Platform } from '../src/platform/platform.js';
import { Registry } from '../src/platform/registry.js';
import { createApp } from '../src/server.js';
import { config as appConfig } from '../src/config.js';

const DAY = 86_400_000;
const webDir = mkdtempSync(join(tmpdir(), 'web-'));
mkdirSync(join(webDir, 'assets'));
writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>app</title><div id=root></div>');
writeFileSync(join(webDir, 'assets', 'app-abc123.js'), 'console.log(1)');
const abertos: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of abertos) await c().catch(() => undefined);
  rmSync(webDir, { recursive: true, force: true });
});

const inboundAuto = defineAutomation({
  id: 'recebe-msg',
  name: 'Receber mensagens',
  version: '2.1.0',
  input: z.object({ messageId: z.string(), api_token: z.string().optional() }),
  secretInputs: ['api_token'],
  config: z.object({ modo: z.enum(['a', 'b']).default('a'), limite: z.number().int().min(1).optional() }),
  connections: { crm: { systems: ['infinitecrm'] } },
  triggers: { schedule: true, inbound: { idempotencyKey: (b) => (b as { messageId?: string }).messageId } },
  concurrency: { key: () => 'unica' },
  async run(ctx) {
    await ctx.sleep(ctx.config.limite ?? 5);
    return { summary: { ok: true } };
  },
});
const plainAuto = defineAutomation({ id: 'so-manual', name: 'Só manual', version: '1.0.0', async run() {} });

async function boot(opts: { secretKey?: string } = {}) {
  const registry = new Registry();
  registry.register(inboundAuto);
  registry.register(plainAuto);
  const platform = await createPlatform({ dbPath: ':memory:', secretKey: opts.secretKey ?? 'chave-mestra-de-teste-bem-comprida-1', registry, log: silentLogger, makeHttp: () => ({ request: async () => ({ status: 200, json: {} }) }) });
  const server = createApp({ platform, webhookSecret: 's3cret', webDir });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.close();
    await platform.stop();
  };
  abertos.push(close);

  /** Cliente com "cookie jar" e CSRF, como o navegador. */
  const client = () => {
    let cookie = '';
    let csrf = '';
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const h: Record<string, string> = { ...headers };
      if (cookie) h.cookie = cookie;
      if (csrf && method !== 'GET' && !('x-csrf-token' in h)) h['x-csrf-token'] = csrf;
      if (body !== undefined) h['content-type'] = 'application/json';
      const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* não é JSON */ }
      return { status: res.status, json, text, headers: res.headers };
    };
    const login = async (username = 'ana', password = 'senha-bem-grande-1') => {
      const r = await call('POST', '/api/login', { username, password });
      const set = r.headers.get('set-cookie');
      if (r.status === 200 && set) {
        cookie = set.split(';')[0]!;
        csrf = r.json.csrf;
      }
      return r;
    };
    return { call, login, get cookie() { return cookie; } };
  };
  return { platform, base, close, client };
}
type T = Awaited<ReturnType<typeof boot>>;
const withUser = async (t: T) => {
  await t.platform.auth.createUser('ana', 'senha-bem-grande-1');
  const c = t.client();
  await c.login();
  return c;
};

/** Cria uma execução pronta no banco, para testar as consultas. */
function seedRun(p: Platform, o: { id: string; automationId?: string; status: any; at: number; scope?: string; instanceId?: string; trigger?: any; error?: string }) {
  const automationId = o.automationId ?? 'recebe-msg';
  p.runs.create({ id: o.id, automationId, automationVersion: p.registry.get(automationId)?.version, trigger: o.trigger ?? 'schedule', scope: o.scope, instanceId: o.instanceId, now: o.at });
  p.runs.setRunning(o.id, o.at + 1000);
  p.runs.finish(o.id, { status: o.status, error: o.error, summary: { n: 1 }, itemsOk: 0, itemsFailed: 0, itemsSkipped: 0, now: o.at + 3000 });
}

test('utilitários: normalizeError agrupa ids e números; tzOffsetSeconds (São Paulo = UTC-3)', () => {
  assert.equal(normalizeError('Paciente 123456 falhou: HTTP 400 id 3f2b7c1e-0a1b-4c2d-8e3f-123456789abc'), 'Paciente <n> falhou: HTTP 400 id <id>');
  assert.equal(normalizeError('  muitos   espaços  '), 'muitos espaços');
  assert.equal(normalizeError('HTTP 400'), 'HTTP 400', 'números curtos (status) são mantidos');
  assert.equal(tzOffsetSeconds('America/Sao_Paulo', Date.parse('2026-06-10T12:00:00Z')), -10800);
  assert.equal(tzOffsetSeconds('UTC'), 0);
});

test('login: sem usuários orienta; senha errada é genérica; cookie HttpOnly + SameSite=Strict; Secure só em HTTPS', async () => {
  const t = await boot();
  const c = t.client();
  assert.deepEqual((await c.call('GET', '/api/status')).json, { hasUsers: false });
  const none = await c.login();
  assert.equal(none.status, 409);
  assert.match(none.json.error, /ctl user:add/);

  await t.platform.auth.createUser('ana', 'senha-bem-grande-1');
  assert.deepEqual((await c.call('GET', '/api/status')).json, { hasUsers: true });
  const bad = await c.login('ana', 'errada');
  const unknown = await c.login('fulano', 'qualquer-coisa-1');
  assert.equal(bad.status, 401);
  assert.deepEqual(bad.json, unknown.json, 'mesma resposta para usuário inexistente e senha errada');

  const ok = await c.login();
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get('set-cookie')!;
  assert.match(cookie, /^sid=[\w-]{40,}/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.doesNotMatch(cookie, /Secure/);
  const https = await fetch(t.base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' }, body: JSON.stringify({ username: 'ana', password: 'senha-bem-grande-1' }) });
  assert.match(https.headers.get('set-cookie')!, /Secure/);

  const me = await c.call('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.user.username, 'ana');
  assert.equal(me.json.timezone, 'America/Sao_Paulo');
  assert.equal(me.json.retentionDays, 30);
  assert.ok(!JSON.stringify(me.json).includes('hash'));
  await t.close();
});

test('rotas protegidas exigem sessão; mutações exigem CSRF e origem igual; logout invalida', async () => {
  const t = await boot();
  const c = await withUser(t);
  const anon = t.client();
  for (const [m, p] of [['GET', '/api/runs'], ['GET', '/api/overview'], ['GET', '/api/instances'], ['GET', '/api/connections'], ['GET', '/api/search?q=abc'], ['POST', '/api/instances']] as const) {
    assert.equal((await anon.call(m, p, m === 'POST' ? {} : undefined)).status, 401, `${m} ${p}`);
  }
  assert.equal((await c.call('GET', '/api/runs')).status, 200);
  assert.equal((await c.call('POST', '/api/instances', { automationId: 'so-manual', name: 'x' }, { 'x-csrf-token': 'errado' })).status, 403);
  assert.equal((await c.call('POST', '/api/instances', { automationId: 'so-manual', name: 'x' }, { origin: 'https://site-malicioso.example' })).status, 403);
  assert.equal((await c.call('POST', '/api/instances', { automationId: 'so-manual', name: 'Normal' })).status, 201);

  assert.equal((await c.call('POST', '/api/logout')).status, 200);
  assert.equal((await c.call('GET', '/api/me')).status, 401, 'cookie antigo não vale mais');
  await t.close();
});

test('limite de tentativas: 5 erros bloqueiam (mesmo com a senha certa) e devolvem 429', async () => {
  const t = await boot();
  await t.platform.auth.createUser('ana', 'senha-bem-grande-1');
  const c = t.client();
  for (let i = 0; i < 5; i++) assert.equal((await c.login('ana', 'errada-' + i)).status, 401);
  const blocked = await c.login('ana', 'senha-bem-grande-1');
  assert.equal(blocked.status, 429);
  assert.ok(blocked.json.retryAfter > 0);
  assert.equal((await t.client().login('outra-pessoa', 'x-bem-grande-123')).status, 401, 'outro usuário (mesmo IP) ainda não bloqueado');
  await t.close();
});

test('trocar a senha exige a atual, valida o tamanho e derruba as outras sessões', async () => {
  const t = await boot();
  const a = await withUser(t);
  const b = t.client();
  await b.login();
  assert.equal((await a.call('POST', '/api/me/password', { current: 'errada', next: 'nova-senha-bem-grande' })).status, 400);
  assert.equal((await a.call('POST', '/api/me/password', { current: 'senha-bem-grande-1', next: 'curta' })).status, 400);
  assert.equal((await a.call('POST', '/api/me/password', { current: 'senha-bem-grande-1', next: 'nova-senha-bem-grande' })).status, 200);
  assert.equal((await b.call('GET', '/api/me')).status, 401, 'a outra sessão caiu');
  assert.equal((await t.client().login('ana', 'senha-bem-grande-1')).status, 401);
  assert.equal((await t.client().login('ana', 'nova-senha-bem-grande')).status, 200);
  await t.close();
});

test('execuções: filtros, paginação com total, esconder ignoradas, detalhe e nomes', async () => {
  const t = await boot();
  const c = await withUser(t);
  const now = Date.now();
  t.platform.instances.create({ id: 'msg-x', automationId: 'recebe-msg', name: 'Clínica X', scope: 'clinica-x' });
  seedRun(t.platform, { id: 'r1', status: 'ok', at: now - 5 * DAY, scope: 'clinica-x', instanceId: 'msg-x' });
  seedRun(t.platform, { id: 'r2', status: 'failed', at: now - 3 * DAY, scope: 'clinica-x', instanceId: 'msg-x', error: 'HTTP 500' });
  seedRun(t.platform, { id: 'r3', status: 'ignored', at: now - 2 * DAY, trigger: 'inbox' });
  seedRun(t.platform, { id: 'r4', status: 'partial', at: now - DAY, automationId: 'so-manual', trigger: 'manual' });

  const all = (await c.call('GET', '/api/runs')).json;
  assert.deepEqual(all.items.map((r: any) => r.id), ['r4', 'r3', 'r2', 'r1']);
  assert.equal(all.total, 4);
  assert.equal(all.items[2].instanceName, 'Clínica X');
  assert.equal(all.items[2].automationName, 'Receber mensagens');
  assert.equal(all.items[2].durationMs, 2000);
  assert.deepEqual((await c.call('GET', '/api/runs?hideIgnored=1')).json.items.map((r: any) => r.id), ['r4', 'r2', 'r1']);
  assert.deepEqual((await c.call('GET', '/api/runs?status=failed,partial')).json.items.map((r: any) => r.id), ['r4', 'r2']);
  assert.deepEqual((await c.call('GET', '/api/runs?automation=recebe-msg&scope=clinica-x')).json.items.map((r: any) => r.id), ['r2', 'r1']);
  assert.deepEqual((await c.call('GET', '/api/runs?trigger=manual')).json.items.map((r: any) => r.id), ['r4']);
  const page = (await c.call('GET', '/api/runs?limit=2&offset=2')).json;
  assert.deepEqual(page.items.map((r: any) => r.id), ['r2', 'r1']);
  assert.equal(page.total, 4);
  assert.equal((await c.call('GET', `/api/runs?since=${now - 2.5 * DAY}`)).json.total, 2, 'só r3 e r4 (datas em ms não podem ser limitadas)');
  assert.equal((await c.call('GET', `/api/runs?until=${now - 2.5 * DAY}`)).json.total, 2, 'r1 e r2');
  assert.equal((await c.call('GET', '/api/runs?status=inventado')).status, 400);
  assert.equal((await c.call('GET', '/api/runs?limit=abc')).status, 400);

  const d = (await c.call('GET', '/api/runs/r2')).json;
  assert.equal(d.error, 'HTTP 500');
  assert.equal(d.automationVersion, '2.1.0');
  assert.equal(d.inbound, true);
  assert.equal((await c.call('GET', '/api/runs/nao-existe')).status, 404);
  await t.close();
});

test('eventos e itens de uma execução: filtros, busca interna, paginação por cursor', async () => {
  const t = await boot();
  const c = await withUser(t);
  seedRun(t.platform, { id: 'r1', status: 'partial', at: Date.now() });
  const { runs } = t.platform;
  runs.addEvent({ runId: 'r1', level: 'info', kind: 'step', message: '▶ Buscar pacientes' });
  runs.addEvent({ runId: 'r1', level: 'error', kind: 'http', message: 'POST crm.test/contato → 400', data: { response: 'telefone inválido' } });
  runs.addEvent({ runId: 'r1', level: 'warn', kind: 'log', message: 'Lote com Conceição' });
  runs.addItem({ runId: 'r1', key: '1', status: 'ok', label: 'Maria Souza', detail: '11999990001' });
  runs.addItem({ runId: 'r1', key: '2', status: 'failed', label: 'João da Conceição', detail: '11999990002', error: 'HTTP 400' });
  runs.addItem({ runId: 'r1', key: '3', status: 'skipped', label: 'Sem Fone' });

  assert.equal((await c.call('GET', '/api/runs/r1/events')).json.items.length, 3);
  assert.deepEqual((await c.call('GET', '/api/runs/r1/events?level=error')).json.items.map((e: any) => e.kind), ['http']);
  assert.deepEqual((await c.call('GET', '/api/runs/r1/events?kind=http')).json.items.length, 1);
  assert.equal((await c.call('GET', '/api/runs/r1/events?q=conceicao')).json.items.length, 1, 'busca ignora acento');
  assert.equal((await c.call('GET', '/api/runs/r1/events?q=inexistente')).json.items.length, 0);
  const first = (await c.call('GET', '/api/runs/r1/events?limit=2')).json;
  assert.equal(first.items.length, 2);
  const rest = (await c.call('GET', `/api/runs/r1/events?after=${first.lastId}`)).json;
  assert.equal(rest.items.length, 1);
  assert.equal(rest.items[0].message, 'Lote com Conceição');
  assert.deepEqual((await c.call('GET', '/api/runs/r1')).json.eventCounts, { info: 1, error: 1, warn: 1 });

  assert.deepEqual((await c.call('GET', '/api/runs/r1/items?status=failed')).json.items.map((i: any) => i.key), ['2']);
  assert.deepEqual((await c.call('GET', '/api/runs/r1/items?q=11999990001')).json.items.map((i: any) => i.key), ['1']);
  assert.deepEqual((await c.call('GET', '/api/runs/r1/items?q=(11) 99999000')).json.items.map((i: any) => i.key).sort(), ['1', '2'], 'telefone com máscara');
  assert.equal((await c.call('GET', '/api/runs/r1/items')).json.items.length, 3);
  await t.close();
});

test('erros agrupados: itens e eventos, com ids/números normalizados e amostras', async () => {
  const t = await boot();
  const c = await withUser(t);
  seedRun(t.platform, { id: 'r1', status: 'partial', at: Date.now() });
  const { runs } = t.platform;
  for (const n of [1, 2, 3]) runs.addItem({ runId: 'r1', key: `p${n}`, status: 'failed', label: `Paciente ${n}`, error: `HTTP 400 {"msg":"telefone inválido 1199999000${n}"}` });
  runs.addItem({ runId: 'r1', key: 'p9', status: 'failed', label: 'Outro', error: 'HTTP 500 CRM fora do ar' });
  runs.addItem({ runId: 'r1', key: 'p10', status: 'ok', label: 'Bom' });
  runs.addEvent({ runId: 'r1', level: 'error', kind: 'http', message: 'POST crm.test/contato → 400' });
  runs.addEvent({ runId: 'r1', level: 'error', kind: 'http', message: 'POST crm.test/contato → 400' });

  const g = (await c.call('GET', '/api/runs/r1/errors')).json.items;
  assert.equal(g[0].count, 3);
  assert.equal(g[0].source, 'item');
  assert.equal(g[0].message, 'HTTP 400 {"msg":"telefone inválido <n>"}');
  assert.deepEqual(g[0].samples.map((s: any) => s.key), ['p1', 'p2', 'p3']);
  assert.ok(g.some((x: any) => x.source === 'event' && x.count === 2));
  assert.ok(g.some((x: any) => x.message === 'HTTP 500 CRM fora do ar' && x.count === 1));
  await t.close();
});

test('CSV: BOM, separador ;, aspas escapadas e proteção contra fórmulas', async () => {
  const t = await boot();
  const c = await withUser(t);
  seedRun(t.platform, { id: 'r1', status: 'ok', at: Date.now() });
  t.platform.runs.addItem({ runId: 'r1', key: '1', status: 'failed', label: '=HYPERLINK("http://x")', detail: 'a;b', error: 'disse "oi"' });
  t.platform.runs.addItem({ runId: 'r1', key: '2', status: 'ok', label: 'Normal' });
  const r = await c.call('GET', '/api/runs/r1/items.csv?status=failed');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type')!, /text\/csv/);
  assert.match(r.headers.get('content-disposition')!, /execucao-r1-failed\.csv/);
  const raw = Buffer.from(await (await fetch(t.base + '/api/runs/r1/items.csv?status=failed', { headers: { cookie: c.cookie } })).arrayBuffer());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM UTF-8 para o Excel abrir acentos certos');
  assert.ok(r.text.startsWith('chave;status;nome;detalhe;erro;quando'));
  assert.match(r.text, /"'=HYPERLINK\(""http:\/\/x""\)"/, 'fórmula neutralizada');
  assert.match(r.text, /"a;b"/);
  assert.match(r.text, /"disse ""oi"""/);
  assert.ok(!r.text.includes('Normal'), 'respeita o filtro de status');
  await t.close();
});

test('busca global em eventos e itens, com status da execução', async () => {
  const t = await boot();
  const c = await withUser(t);
  seedRun(t.platform, { id: 'r1', status: 'failed', at: Date.now() - 1000, scope: 'clinica-x' });
  seedRun(t.platform, { id: 'r2', status: 'ok', at: Date.now(), automationId: 'so-manual' });
  t.platform.runs.addEvent({ runId: 'r1', level: 'error', kind: 'http', message: 'timeout ao falar com o CRM' });
  t.platform.runs.addEvent({ runId: 'r2', level: 'info', kind: 'log', message: 'timeout configurado' });
  t.platform.runs.addItem({ runId: 'r1', key: '77', status: 'failed', label: 'Ana Beatriz', detail: '38999566564' });

  assert.equal((await c.call('GET', '/api/search?q=a')).status, 400);
  const ev = (await c.call('GET', '/api/search?q=timeout')).json.items;
  assert.equal(ev.length, 2);
  assert.equal(ev[1].runStatus, 'failed');
  assert.equal(ev[1].scope, 'clinica-x');
  assert.equal((await c.call('GET', '/api/search?q=timeout&level=error')).json.items.length, 1);
  assert.equal((await c.call('GET', '/api/search?q=timeout&automation=so-manual')).json.items.length, 1);
  const it = (await c.call('GET', '/api/search?q=(38) 99956&in=items')).json.items;
  assert.equal(it[0].key, '77');
  assert.equal(it[0].runId, 'r1');
  await t.close();
});

test('painel: totais por janela, série diária de 30 dias, automações, atenção e entrada', async () => {
  const t = await boot();
  const c = await withUser(t);
  const now = Date.now();
  t.platform.instances.create({ id: 'a1', automationId: 'recebe-msg', name: 'A1', enabled: true, scheduleCron: '0 6 * * *' });
  t.platform.instances.setNextRun('a1', now + 3600_000);
  seedRun(t.platform, { id: 'h1', status: 'ok', at: now - 2 * 3600_000 });
  seedRun(t.platform, { id: 'h2', status: 'failed', at: now - 3 * 3600_000, error: 'quebrou' });
  seedRun(t.platform, { id: 'h3', status: 'ok', at: now - 3 * DAY });
  seedRun(t.platform, { id: 'h4', status: 'ok', at: now - 20 * DAY });
  seedRun(t.platform, { id: 'h5', status: 'ignored', at: now - 3600_000 });
  t.platform.runs.create({ id: 'vivo', automationId: 'so-manual', trigger: 'manual' });
  t.platform.runs.setRunning('vivo');
  t.platform.inbox.enqueue({ instanceId: 'a1', idempotencyKey: 'x', payload: {}, status: 'ignored', reason: 'desligada' });

  const o = (await c.call('GET', '/api/overview')).json;
  assert.equal(o.totals['24h'].ok, 1);
  assert.equal(o.totals['24h'].failed, 1);
  assert.equal(o.totals['24h'].ignored, 1);
  assert.equal(o.totals['7d'].ok, 2);
  assert.equal(o.totals['30d'].ok, 3);
  assert.equal(o.daily.length, 30);
  assert.equal(o.daily.reduce((s: number, d: any) => s + d.ok, 0), 3);
  assert.equal(o.daily.reduce((s: number, d: any) => s + d.failed, 0), 1);
  assert.equal(o.daily.reduce((s: number, d: any) => s + d.ok + d.partial + d.failed + d.other, 0), 5, 'ignoradas fora da série; "vivo" entra em other');
  assert.deepEqual(o.running.map((r: any) => r.id), ['vivo']);
  assert.deepEqual(o.attention.map((r: any) => r.id), ['h2']);
  const a = o.automations.find((x: any) => x.id === 'recebe-msg');
  assert.equal(a.lastRun.id, 'h1');
  assert.equal(a.runs7d, 3);
  assert.ok(Math.abs(a.successRate7d - 2 / 3) < 1e-9);
  assert.deepEqual(a.instances, { total: 1, enabled: 1 });
  assert.ok(a.nextRunAt > now);
  assert.equal(o.automations.find((x: any) => x.id === 'so-manual').successRate7d, null);
  assert.equal(o.inbox.ignored, 1);
  await t.close();
});

test('automações: JSON Schema para formulários, com segredos marcados', async () => {
  const t = await boot();
  const c = await withUser(t);
  const list = (await c.call('GET', '/api/automations')).json.items;
  const a = list.find((x: any) => x.id === 'recebe-msg');
  assert.equal(a.inputSchema.properties.api_token['x-secret'], true);
  assert.equal(a.inputSchema.properties.messageId.type, 'string');
  assert.deepEqual(a.inputSchema.required, ['messageId']);
  assert.deepEqual(a.configSchema.properties.modo.enum, ['a', 'b']);
  assert.deepEqual(a.connections, { crm: { systems: ['infinitecrm'] } });
  assert.deepEqual(a.triggers, { schedule: true, inbound: true, webhooks: [] });
  assert.equal(list.find((x: any) => x.id === 'so-manual').inputSchema, null);
  await t.close();
});

test('instâncias: criar (id por slug, único), validar, editar, ligar/desligar, token, executar, apagar', async () => {
  const t = await boot();
  const c = await withUser(t);
  t.platform.connections.create({ id: 'crm-ok', system: 'infinitecrm', name: 'CRM', secrets: { token: 'segredo-do-crm-123' } });
  t.platform.connections.create({ id: 'feegow-x', system: 'feegow', name: 'FG', secrets: { token: 'outro-segredo-12' } });

  const bad = (body: object) => c.call('POST', '/api/instances', { automationId: 'recebe-msg', name: 'Teste', ...body });
  assert.equal((await bad({ automationId: 'nao-existe' })).status, 400);
  assert.equal((await bad({ name: '' })).status, 400);
  assert.match((await bad({ scheduleCron: 'xyz' })).json.error, /Agendamento inválido/);
  assert.match((await c.call('POST', '/api/instances', { automationId: 'so-manual', name: 'S', scheduleCron: '* * * * *' })).json.error, /não aceita agendamento/);
  assert.match((await bad({ connections: { crm: 'feegow-x' } })).json.error, /aceita: infinitecrm/);
  assert.match((await bad({ connections: { crm: 'nao-existe' } })).json.error, /não existe/);
  assert.match((await bad({ connections: { outro: 'crm-ok' } })).json.error, /papel/);
  assert.match((await bad({ config: { modo: 'z' } })).json.error, /Configuração inválida: modo/);

  const created = await c.call('POST', '/api/instances', { automationId: 'recebe-msg', name: 'Clínica São João', scope: 'sao-joao', config: { modo: 'b' }, connections: { crm: 'crm-ok' }, scheduleCron: '0 6 * * *' });
  assert.equal(created.status, 201);
  assert.equal(created.json.id, 'clinica-sao-joao');
  assert.equal(created.json.enabled, false);
  assert.equal(created.json.scheduleTz, 'America/Sao_Paulo');
  assert.match(created.json.webhookPath, /^\/hooks\/clinica-sao-joao\/[0-9a-f]{48}$/);
  assert.equal((await c.call('POST', '/api/instances', { automationId: 'recebe-msg', name: 'Clínica São João' })).json.id, 'clinica-sao-joao-2');
  assert.equal((await c.call('POST', '/api/instances', { automationId: 'recebe-msg', name: 'x', id: 'clinica-sao-joao' })).status, 409);
  assert.equal((await c.call('POST', '/api/instances', { automationId: 'so-manual', name: 'Manual' })).json.webhookPath, null);

  const id = 'clinica-sao-joao';
  assert.equal((await c.call('PATCH', `/api/instances/${id}`, { scheduleCron: 'invalido' })).status, 400);
  const patched = (await c.call('PATCH', `/api/instances/${id}`, { name: 'Novo nome', scheduleCron: '', config: { modo: 'a', limite: 5 } })).json;
  assert.equal(patched.name, 'Novo nome');
  assert.equal(patched.scheduleCron, null);
  assert.equal((await c.call('POST', `/api/instances/${id}/enable`)).json.enabled, true);
  assert.equal((await c.call('POST', `/api/instances/${id}/disable`)).json.enabled, false);
  const tok = created.json.webhookPath;
  assert.notEqual((await c.call('POST', `/api/instances/${id}/rotate-token`)).json.webhookPath, tok);

  const run = await c.call('POST', `/api/instances/${id}/run`, { input: { messageId: 'm1' } });
  assert.equal(run.status, 202);
  const dup = await c.call('POST', `/api/instances/${id}/run`, { input: { messageId: 'm2' } });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.runId, run.json.runId);
  assert.equal((await c.call('POST', `/api/instances/${id}/run`, { input: {} })).status, 400, 'entrada inválida (messageId)');
  for (let i = 0; i < 100 && t.platform.runs.get(run.json.runId)!.status !== 'ok'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(t.platform.runs.get(run.json.runId)!.trigger, 'manual');

  assert.equal((await c.call('DELETE', `/api/instances/${id}`)).status, 200);
  assert.equal((await c.call('GET', `/api/instances/${id}`)).status, 404);
  assert.equal((await c.call('GET', '/api/instances?automation=so-manual')).json.items.length, 1);
  await t.close();
});

test('conexões: nunca devolvem segredos; mesclam ao editar; recusam apagar em uso; sem chave mestra dá 503', async () => {
  const t = await boot();
  const c = await withUser(t);
  appConfig.crmAllowedHosts.push('crm.test');
  const evil = await c.call('POST', '/api/connections', { system: 'InfiniteCRM', name: 'Mau', secrets: { token: 'x' }, config: { baseUrl: 'https://coletor.atacante.test' } });
  assert.equal(evil.status, 400, 'URL do CRM fora da lista é recusada (o token iria para outro servidor)');
  assert.match(evil.json.error, /não permitido/);
  const created = await c.call('POST', '/api/connections', { system: 'InfiniteCRM', name: 'CRM da Clínica X', secrets: { token: 'pn_segredo_muito_secreto' }, config: { baseUrl: 'https://crm.test' } });
  assert.equal(created.status, 201);
  assert.equal(created.json.id, 'infinitecrm-crm-da-clinica-x');
  assert.equal(created.json.system, 'infinitecrm');
  assert.deepEqual(created.json.secretKeys, ['token']);
  assert.ok(!created.text.includes('pn_segredo_muito_secreto'));
  assert.equal((await c.call('POST', '/api/connections', { system: 's', name: 'sem segredos', secrets: {} })).status, 400);
  assert.equal((await c.call('POST', '/api/connections', { system: 's', name: 'n', secrets: { 'ruim nome': 'x' } })).status, 400);

  const list = await c.call('GET', '/api/connections');
  assert.ok(!list.text.includes('pn_segredo_muito_secreto'));
  assert.equal(list.json.keyConfigured, true);

  const id = created.json.id;
  const p = await c.call('PATCH', `/api/connections/${id}`, { name: 'Renomeada', secrets: { extra: 'novo-valor-123', token: '' } });
  assert.deepEqual(p.json.secretKeys.sort(), ['extra', 'token']);
  assert.equal(t.platform.connections.get(id)!.secrets.token, 'pn_segredo_muito_secreto', 'valor vazio = não altera');

  t.platform.instances.create({ id: 'usa', automationId: 'recebe-msg', name: 'U', connections: { crm: id } });
  assert.deepEqual((await c.call('GET', '/api/connections')).json.items[0].usedBy, ['usa']);
  assert.equal((await c.call('DELETE', `/api/connections/${id}`)).status, 409);
  t.platform.instances.delete('usa');
  assert.equal((await c.call('DELETE', `/api/connections/${id}`)).status, 200);
  assert.equal((await c.call('DELETE', `/api/connections/${id}`)).status, 404);
  await t.close();

  const semChave = await boot({ secretKey: '' });
  const c2 = await withUser(semChave);
  assert.equal((await c2.call('GET', '/api/connections')).json.keyConfigured, false);
  const r = await c2.call('POST', '/api/connections', { system: 'feegow', name: 'FG', secrets: { token: 'abcdef-123456' } });
  assert.equal(r.status, 503);
  assert.match(r.json.error, /APP_SECRET_KEY/);
  await semChave.close();
});

test('entrada: lista com prévia do payload, detalhe completo, filtro por status', async () => {
  const t = await boot();
  const c = await withUser(t);
  t.platform.instances.create({ id: 'in1', automationId: 'recebe-msg', name: 'Entrada 1', enabled: true });
  const a = t.platform.inbox.enqueue({ instanceId: 'in1', idempotencyKey: 'a', payload: { messageId: 'a', texto: 'x'.repeat(1000) } });
  t.platform.inbox.enqueue({ instanceId: 'in1', idempotencyKey: 'b', payload: { messageId: 'b' }, status: 'ignored', reason: 'Instância desligada' });
  const list = (await c.call('GET', '/api/inbox')).json;
  assert.equal(list.total, 2);
  assert.equal(list.items[0].instanceName, 'Entrada 1');
  assert.ok(list.items[1].payloadPreview.length <= 301);
  assert.equal(list.items[1].payload, undefined);
  assert.equal((await c.call('GET', '/api/inbox?status=ignored')).json.items.length, 1);
  assert.equal((await c.call('GET', `/api/inbox/${a.id}`)).json.payload.texto.length, 1000);
  assert.equal((await c.call('GET', '/api/inbox/9999')).status, 404);
  await t.close();
});

test('interface: index.html nas rotas da SPA, assets com cache longo, 404 para asset inexistente, sem path traversal, cabeçalhos de segurança', async () => {
  const t = await boot();
  const c = t.client();
  for (const p of ['/', '/execucoes/abc', '/instancias']) {
    const r = await c.call('GET', p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type')!, /text\/html/);
    assert.match(r.text, /<div id=root>/);
    assert.equal(r.headers.get('cache-control'), 'no-cache');
  }
  const asset = await c.call('GET', '/assets/app-abc123.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type')!, /javascript/);
  assert.match(asset.headers.get('cache-control')!, /immutable/);
  assert.equal((await c.call('GET', '/assets/nao-existe.js')).status, 404);
  // tentativas de sair da pasta nunca devolvem arquivos do sistema (caem na SPA ou são recusadas)
  for (const evil of ['/..%2f..%2f..%2fetc%2fpasswd', '/%2e%2e/%2e%2e/etc/passwd', '/assets/..%2f..%2f..%2f..%2fetc%2fpasswd', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd.txt']) {
    const r = await c.call('GET', evil);
    assert.doesNotMatch(r.text, /root:.*:0:0/, evil);
    assert.ok(r.status === 200 ? r.text.includes('<div id=root>') : [403, 404].includes(r.status), `${evil} -> ${r.status}`);
  }
  assert.equal((await c.call('GET', '/%00')).status, 400);
  assert.equal((await c.call('GET', '/api/nao-existe')).status, 401, 'API desconhecida sem sessão: 401');
  const h = (await c.call('GET', '/')).headers;
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('x-frame-options'), 'DENY');
  assert.match(h.get('content-security-policy')!, /default-src 'self'/);
  // rotas legadas e /health continuam funcionando ao lado da interface
  assert.equal((await c.call('GET', '/health')).status, 200);
  assert.equal((await c.call('POST', '/sync', {})).status, 401);
  await t.close();
});

test('API autenticada: rota desconhecida dá 404 em JSON', async () => {
  const t = await boot();
  const c = await withUser(t);
  const r = await c.call('GET', '/api/nao-existe');
  assert.equal(r.status, 404);
  assert.match(r.json.error, /não encontrada/);
  await t.close();
});
