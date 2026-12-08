import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { z } from 'zod';
import { silentLogger } from '../src/logger.js';
import { defineAutomation, ValidationError, type AutomationDef } from '../src/platform/automation.js';
import { createPlatform } from '../src/platform/platform.js';
import { Registry } from '../src/platform/registry.js';
import { createApp } from '../src/server.js';
import { FakePainel } from './helpers.js';

const mk = async (defs: AutomationDef[]) => {
  const registry = new Registry();
  defs.forEach((d) => registry.register(d));
  return createPlatform({ dbPath: ':memory:', registry, painel: new FakePainel(), log: silentLogger, makeHttp: () => ({ request: async () => ({ status: 200, json: {} }) }) });
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout esperando condição');
    await wait(5);
  }
};

async function serve(p: Awaited<ReturnType<typeof mk>>, o: { webhookSecret?: string; allowedOrigins?: string[]; painelSupabaseUrl?: string } = {}) {
  const server = createApp({ platform: p, webhookSecret: o.webhookSecret ?? 's3cret', allowedOrigins: o.allowedOrigins, painelSupabaseUrl: o.painelSupabaseUrl, webDir: '/nao/existe' });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => server.close() };
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('registro: automação sem webhook e rota repetida são recusadas', () => {
  const r = new Registry();
  assert.throws(() => r.register(defineAutomation({ id: 'sem-rota', name: 'x', version: '1', async run() {} })), /sem webhooks/);
  r.register(defineAutomation({ id: 'a1', name: 'a', version: '1', webhooks: [{ path: 'x' }], async run() {} }));
  assert.throws(() => r.register(defineAutomation({ id: 'a2', name: 'b', version: '1', webhooks: [{ path: 'x' }], async run() {} })), /já usada/);
});

test('webhook: /health aberto; segredo obrigatório; validação 400; conflito 409 por conta; /jobs; origem vira o gatilho', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const auto = defineAutomation({
    id: 'avulsa', name: 'A', version: '1',
    input: z.object({ conta_id: z.string(), automation_id: z.string().optional(), dry_run: z.boolean().optional() }),
    secretInputs: ['api_token'],
    scopeOf: (i) => i.conta_id,
    concurrency: { key: (i) => i.input.conta_id },
    webhooks: [{ path: 'minha-automacao', map: (b) => { if (b.tipo === 'errado') throw new ValidationError('tipo não corresponde'); return b; } }, { path: 'sync' }],
    async run() { await gate; return { summary: { sincronizados: 7 } }; },
  });
  const p = await mk([auto]);
  const { base, close } = await serve(p);
  const body = { conta_id: 'c1', automation_id: 'a-uuid', api_token: 'TOKEN-ANTIGO-NO-CORPO', dry_run: true, origem: 'manual' };

  const health = (await (await fetch(base + '/health')).json()) as { ok: boolean; painel: boolean };
  assert.deepEqual(health, { ok: true, automacoes: 1, painel: true });
  assert.equal((await post(base + '/webhook/minha-automacao', body)).status, 401);
  assert.equal((await post(base + '/webhook/minha-automacao', body, { 'x-webhook-secret': 'errado' })).status, 401);
  const H = { 'x-webhook-secret': 's3cret' };
  assert.equal((await post(base + '/webhook/nao-existe', body, H)).status, 404);
  assert.equal((await post(base + '/webhook/minha-automacao', 'isso não é json', H)).status, 400);
  assert.equal((await post(base + '/webhook/minha-automacao', [1, 2], H)).status, 400);
  assert.equal((await post(base + '/webhook/minha-automacao', { ...body, tipo: 'errado' }, H)).status, 400);
  assert.equal((await post(base + '/webhook/minha-automacao', { automation_id: 'x' }, H)).status, 400, 'sem conta_id');

  const r1 = await post(base + '/webhook/minha-automacao', body, H);
  assert.equal(r1.status, 202);
  const j1 = (await r1.json()) as { jobId: string; contaId: string; status: string };
  assert.equal(j1.contaId, 'c1');
  assert.equal(p.runs.get(j1.jobId)!.trigger, 'manual');
  const r2 = await post(base + '/webhook/minha-automacao', body, H);
  assert.equal(r2.status, 409);
  assert.equal(((await r2.json()) as { jobId: string }).jobId, j1.jobId);
  assert.equal((await post(base + '/sync', body, H)).status, 409, 'mesma conta por outro endereço');
  const outra = await post(base + '/webhook/minha-automacao', { conta_id: 'c2', origem: 'agendamento' }, H);
  assert.equal(outra.status, 202);
  assert.equal(p.runs.get(((await outra.json()) as { jobId: string }).jobId)!.trigger, 'schedule');

  assert.equal((await fetch(`${base}/jobs/${j1.jobId}`)).status, 401);
  const running = (await (await fetch(`${base}/jobs/${j1.jobId}`, { headers: H })).json()) as Record<string, unknown>;
  assert.equal(running.status, 'running');
  assert.equal(running.contaId, 'c1');
  assert.equal(running.automationId, 'a-uuid');
  assert.equal(running.trigger, 'manual');

  release();
  await until(() => p.runs.get(j1.jobId)!.status === 'ok');
  const done = (await (await fetch(`${base}/jobs/${j1.jobId}`, { headers: H })).json()) as { status: string; report: unknown };
  assert.equal(done.status, 'ok');
  assert.deepEqual(done.report, { sincronizados: 7 });
  assert.equal((await fetch(`${base}/jobs/inexistente`, { headers: H })).status, 404);
  assert.ok(!JSON.stringify(p.runs.get(j1.jobId)).includes('TOKEN-ANTIGO-NO-CORPO'), 'token que viesse no corpo não vai para o banco');
  close();
  await p.stop();
});

test('CORS só para origens liberadas; CSP libera o Supabase do painel', async () => {
  const p = await mk([defineAutomation({ id: 'xx', name: 'x', version: '1', webhooks: [{ path: 'x' }], async run() {} })]);
  const { base, close } = await serve(p, { allowedOrigins: ['https://painel.exemplo.com'], painelSupabaseUrl: 'https://abc.supabase.co' });
  const ok = await fetch(base + '/api/me', { method: 'OPTIONS', headers: { origin: 'https://painel.exemplo.com' } });
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://painel.exemplo.com');
  const no = await fetch(base + '/api/me', { method: 'OPTIONS', headers: { origin: 'https://malicioso.com' } });
  assert.equal(no.headers.get('access-control-allow-origin'), null);
  const csp = (await fetch(base + '/health')).headers.get('content-security-policy')!;
  assert.match(csp, /connect-src 'self' https:\/\/abc\.supabase\.co wss:\/\/abc\.supabase\.co/);
  close();
  await p.stop();
});

test('boot: execuções penduradas viram interrompidas', async () => {
  const p = await mk([defineAutomation({ id: 'xx', name: 'x', version: '1', webhooks: [{ path: 'x' }], async run() {} })]);
  p.runs.create({ id: 'velha', automationId: 'xx', trigger: 'manual' });
  p.runs.setRunning('velha');
  p.start();
  assert.equal(p.runs.get('velha')!.status, 'interrupted');
  await p.stop();
});
