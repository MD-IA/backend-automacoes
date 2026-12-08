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
import { FakePainel } from './helpers.js';
import { Registry } from '../src/platform/registry.js';
import { createApp } from '../src/server.js';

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

const syncAuto = defineAutomation({
  id: 'recebe-msg',
  name: 'Receber mensagens',
  version: '2.1.0',
  input: z.object({ conta_id: z.string(), api_token: z.string().optional() }),
  secretInputs: ['api_token'],
  scopeOf: (i) => i.conta_id,
  webhooks: [{ path: 'recebe-msg' }, { path: 'recebe-msg-antigo' }],
  async run(ctx) {
    await ctx.sleep(5);
    return { summary: { ok: true } };
  },
});
const plainAuto = defineAutomation({ id: 'so-manual', name: 'Só manual', version: '1.0.0', webhooks: [{ path: 'so-manual' }], async run() {} });

async function boot(opts: { painel?: FakePainel | null } = {}) {
  const registry = new Registry();
  registry.register(syncAuto);
  registry.register(plainAuto);
  const painel = opts.painel === undefined ? new FakePainel() : opts.painel;
  const platform = await createPlatform({ dbPath: ':memory:', registry, painel, log: silentLogger, makeHttp: () => ({ request: async () => ({ status: 200, json: {} }) }) });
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

  /** Cliente como o painel: manda o access token do Supabase em Authorization. */
  const client = (token?: string) => {
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const h: Record<string, string> = { ...headers };
      if (token) h.authorization = `Bearer ${token}`;
      if (body !== undefined) h['content-type'] = 'application/json';
      const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* não é JSON */ }
      return { status: res.status, json, text, headers: res.headers };
    };
    return { call, token };
  };
  return { platform, base, close, client, painel };
}
type T = Awaited<ReturnType<typeof boot>>;
const withUser = async (t: T) => t.client('token-bom');

/** Cria uma execução pronta no banco, para testar as consultas. */
function seedRun(p: Platform, o: { id: string; automationId?: string; status: any; at: number; scope?: string; trigger?: any; error?: string; input?: unknown }) {
  const automationId = o.automationId ?? 'recebe-msg';
  p.runs.create({ id: o.id, automationId, automationVersion: p.registry.get(automationId)?.version, trigger: o.trigger ?? 'schedule', scope: o.scope, input: o.input, now: o.at });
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

test('login do painel: sem Bearer 401; token inválido 401; Supabase fora 503; hub sem painel 503; /api/me', async () => {
  const t = await boot();
  const anon = t.client();
  for (const p of ['/api/runs', '/api/overview', '/api/automations', '/api/search?q=abc', '/api/me', '/api/runs/x/cancel']) {
    assert.equal((await anon.call(p.endsWith('cancel') ? 'POST' : 'GET', p)).status, 401, p);
  }
  assert.equal((await t.client('token-falso').call('GET', '/api/runs')).status, 401);
  const me = await (await withUser(t)).call('GET', '/api/me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.json.user, { id: 'u1', email: 'admin@teste.com' });
  assert.equal(me.json.timezone, 'America/Sao_Paulo');
  assert.equal(me.json.retentionDays, 30);

  t.painel!.verifyUser = async () => { throw new Error('fora do ar'); };
  assert.equal((await (await withUser(t)).call('GET', '/api/runs')).status, 503);

  const sem = await boot({ painel: null });
  const r = await sem.client('token-bom').call('GET', '/api/runs');
  assert.equal(r.status, 503);
  assert.match(r.json.error, /PAINEL_SUPABASE_URL/);
  await t.close();
  await sem.close();
});

test('cancelar uma execução em andamento', async () => {
  const t = await boot();
  const c = await withUser(t);
  const { run, done } = t.platform.engine.start({ automationId: 'recebe-msg', trigger: 'manual', input: { conta_id: 'c1' } });
  assert.deepEqual((await c.call('POST', `/api/runs/${run.id}/cancel`)).json, { cancelled: true });
  assert.equal((await done).status, 'cancelled');
  assert.deepEqual((await c.call('POST', `/api/runs/${run.id}/cancel`)).json, { cancelled: false });
  await t.close();
});

test('execuções: filtros, paginação com total, esconder ignoradas, detalhe e nomes', async () => {
  const t = await boot();
  const c = await withUser(t);
  const now = Date.now();
  seedRun(t.platform, { id: 'r1', status: 'ok', at: now - 5 * DAY, scope: 'clinica-x' });
  seedRun(t.platform, { id: 'r2', status: 'failed', at: now - 3 * DAY, scope: 'clinica-x', error: 'HTTP 500', input: { conta_id: 'clinica-x', automation_id: 'uuid-painel' } });
  seedRun(t.platform, { id: 'r3', status: 'ignored', at: now - 2 * DAY, trigger: 'webhook' });
  seedRun(t.platform, { id: 'r4', status: 'partial', at: now - DAY, automationId: 'so-manual', trigger: 'manual' });

  const all = (await c.call('GET', '/api/runs')).json;
  assert.deepEqual(all.items.map((r: any) => r.id), ['r4', 'r3', 'r2', 'r1']);
  assert.equal(all.total, 4);
  assert.equal(all.items[2].scope, 'clinica-x');
  assert.equal(all.items[2].painelAutomationId, 'uuid-painel');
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
  assert.equal(d.automationName, 'Receber mensagens');
  assert.deepEqual(d.input, { conta_id: 'clinica-x', automation_id: 'uuid-painel' });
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
  const raw = Buffer.from(await (await fetch(t.base + '/api/runs/r1/items.csv?status=failed', { headers: { authorization: `Bearer ${c.token}` } })).arrayBuffer());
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

test('visão geral: totais por janela, série diária de 30 dias, automações e atenção', async () => {
  const t = await boot();
  const c = await withUser(t);
  const now = Date.now();
  seedRun(t.platform, { id: 'h1', status: 'ok', at: now - 2 * 3600_000 });
  seedRun(t.platform, { id: 'h2', status: 'failed', at: now - 3 * 3600_000, error: 'quebrou' });
  seedRun(t.platform, { id: 'h3', status: 'ok', at: now - 3 * DAY });
  seedRun(t.platform, { id: 'h4', status: 'ok', at: now - 20 * DAY });
  seedRun(t.platform, { id: 'h5', status: 'ignored', at: now - 3600_000 });
  t.platform.runs.create({ id: 'vivo', automationId: 'so-manual', trigger: 'manual' });
  t.platform.runs.setRunning('vivo');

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
  assert.equal(o.automations.find((x: any) => x.id === 'so-manual').successRate7d, null);
  await t.close();
});

test('automações do hub: endereços de webhook para cadastrar no painel', async () => {
  const t = await boot();
  const c = await withUser(t);
  const list = (await c.call('GET', '/api/automations')).json.items;
  const a = list.find((x: any) => x.id === 'recebe-msg');
  assert.deepEqual(a.webhooks, ['/webhook/recebe-msg', '/webhook/recebe-msg-antigo']);
  assert.equal(a.version, '2.1.0');
  assert.equal(a.lastRun, null);
  await t.close();
});

test('interface: index.html nas rotas da SPA, assets com cache longo, 404 para asset inexistente, sem path traversal, cabeçalhos de segurança', async () => {
  const t = await boot();
  const c = t.client();
  for (const p of ['/', '/execucoes/abc', '/automacoes/123']) {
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
  assert.equal((await c.call('GET', '/api/nao-existe')).status, 401, 'API desconhecida sem login: 401');
  const h = (await c.call('GET', '/')).headers;
  assert.equal(h.get('x-content-type-options'), 'nosniff');
  assert.equal(h.get('x-frame-options'), 'DENY');
  assert.match(h.get('content-security-policy')!, /default-src 'self'/);
  // /health e os webhooks continuam funcionando ao lado do painel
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
