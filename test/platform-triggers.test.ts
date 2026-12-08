import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { z } from 'zod';
import { silentLogger } from '../src/logger.js';
import { defineAutomation, ValidationError, type AutomationDef } from '../src/platform/automation.js';
import { Registry } from '../src/platform/registry.js';
import { createPlatform } from '../src/platform/platform.js';
import { nextFire, validateSchedule } from '../src/platform/scheduler.js';
import { createApp } from '../src/server.js';

const KEY = 'chave-mestra-de-teste-bem-comprida-1';
const mk = async (defs: AutomationDef[], extra: Record<string, unknown> = {}) => {
  const registry = new Registry();
  defs.forEach((d) => registry.register(d));
  return createPlatform({ dbPath: ':memory:', secretKey: KEY, registry, log: silentLogger, makeHttp: () => ({ request: async () => ({ status: 200, json: {} }) }), ...extra });
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 2000) => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('timeout esperando condição');
    await wait(5);
  }
};

// ───────────── agendador ─────────────

const cronAuto = (run: AutomationDef['run'] = async () => ({ summary: { ok: true } })) => defineAutomation({ id: 'diaria', name: 'Diária', version: '1', scopeOf: () => 'clinica-x', triggers: { schedule: true }, run });

test('nextFire respeita o fuso (08:00 em São Paulo = 11:00 UTC) e valida cron', () => {
  assert.equal(new Date(nextFire('0 8 * * *', 'America/Sao_Paulo', Date.parse('2026-12-08T12:00:00Z'))).toISOString(), '2026-12-09T11:00:00.000Z');
  assert.throws(() => validateSchedule('isso não é cron', 'America/Sao_Paulo'), /Agendamento inválido/);
  assert.throws(() => validateSchedule('0 8 * * *', 'Marte/Olimpo'), /Agendamento inválido/);
});

test('agendador: 1º ciclo só marca a próxima; dispara quando chega a hora; recalcula; pula perdidas', async () => {
  const p = await mk([cronAuto()]);
  p.settings.update('diaria', { enabled: true, scheduleCron: '0 8 * * *', scheduleTz: 'America/Sao_Paulo' });
  const t0 = Date.parse('2026-12-08T10:00:00Z'); // 07:00 em São Paulo
  assert.deepEqual(p.scheduler.tick(t0), []);
  assert.equal(new Date(p.settings.get('diaria')!.nextRunAt!).toISOString(), '2026-12-08T11:00:00.000Z');
  assert.deepEqual(p.scheduler.tick(Date.parse('2026-12-08T10:59:59Z')), []);

  // servidor "ficou fora" por 3 dias: dispara UMA vez (não 3) e agenda o próximo a partir de agora
  assert.deepEqual(p.scheduler.tick(Date.parse('2026-12-11T12:30:00Z')), ['diaria']);
  assert.equal(new Date(p.settings.get('diaria')!.nextRunAt!).toISOString(), '2026-12-12T11:00:00.000Z');
  await until(() => p.runs.list({ status: 'ok' }).length === 1);
  const r = p.runs.list()[0]!;
  assert.equal(r.trigger, 'schedule');
  assert.equal(r.scope, 'clinica-x');
  assert.equal(r.automationId, 'diaria');
  assert.deepEqual(p.scheduler.tick(Date.parse('2026-12-11T12:31:00Z')), []);
  await p.stop();
});

test('agendador: automação desligada não dispara; mudar o cron zera a próxima execução', async () => {
  const p = await mk([cronAuto()]);
  p.settings.update('diaria', { enabled: false, scheduleCron: '* * * * *' });
  p.scheduler.tick(Date.now());
  p.scheduler.tick(Date.now() + 120_000);
  assert.equal(p.runs.list().length, 0);
  p.settings.setEnabled('diaria', true);
  p.scheduler.tick(1_000_000);
  assert.ok(p.settings.get('diaria')!.nextRunAt);
  p.settings.update('diaria', { scheduleCron: '0 9 * * *' });
  assert.equal(p.settings.get('diaria')!.nextRunAt, null);
  await p.stop();
});

test('agendador: disparo pulado quando a anterior ainda roda fica REGISTRADO como ignorado', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const lenta = defineAutomation({ id: 'lenta', name: 'L', version: '1', triggers: { schedule: true }, concurrency: { key: () => 'unica' }, async run() { await gate; } });
  const p = await mk([lenta]);
  p.settings.update('lenta', { scheduleCron: '* * * * *' });
  const t = Date.parse('2026-12-08T10:00:10Z');
  p.scheduler.tick(t); // marca
  assert.deepEqual(p.scheduler.tick(t + 60_000), ['lenta']); // dispara e fica rodando
  assert.deepEqual(p.scheduler.tick(t + 120_000), []); // conflito
  const ign = p.runs.list({ status: 'ignored' });
  assert.equal(ign.length, 1);
  assert.match(p.runs.events(ign[0]!.id)[0]!.message, /ainda está em andamento/);
  release();
  await p.stop();
});

test('agendador: config inválida e cron inválido não derrubam o ciclo', async () => {
  const comCfg = defineAutomation({ id: 'comcfg', name: 'C', version: '1', triggers: { schedule: true }, config: z.object({ n: z.number() }), async run() {} });
  const semAgenda = defineAutomation({ id: 'sem-agenda', name: 'S', version: '1', async run() {} });
  const p = await mk([comCfg, semAgenda, cronAuto()]);
  p.settings.update('comcfg', { scheduleCron: '* * * * *', config: { n: 'texto' } });
  p.settings.update('diaria', { scheduleCron: 'xyz' });
  p.settings.update('sem-agenda', { scheduleCron: '* * * * *' });
  const t = Date.parse('2026-12-08T10:00:10Z');
  p.scheduler.tick(t);
  p.scheduler.tick(t + 60_000);
  const failed = p.runs.list({ status: 'failed' });
  assert.equal(failed.length, 1);
  assert.match(failed[0]!.error!, /Configuração da automação inválida/);
  await p.stop();
});

// ───────────── fila de entrada ─────────────

const msgAuto = (run: AutomationDef['run'], inbound: Record<string, unknown> = {}) =>
  defineAutomation({
    id: 'recebe-msg', name: 'Recebe', version: '1',
    input: z.object({ messageId: z.string(), texto: z.string() }),
    triggers: { inbound: { idempotencyKey: (b) => (b as { messageId?: string }).messageId, maxAttempts: 3, retryDelayMs: 1, ...inbound } },
    run,
  });

test('fila de entrada: vira execução com o payload, marca como feita e guarda o id da execução', async () => {
  const vistos: string[] = [];
  const p = await mk([msgAuto(async (ctx) => { vistos.push(ctx.input.texto); return { summary: { eco: ctx.input.texto } }; })]);
  const { id } = p.inbox.enqueue({ automationId: 'recebe-msg', idempotencyKey: 'm1', payload: { messageId: 'm1', texto: 'oi' } });
  p.inboxWorker.tick();
  await until(() => p.inbox.get(id)!.status === 'done');
  assert.deepEqual(vistos, ['oi']);
  const row = p.inbox.get(id)!;
  assert.equal(p.runs.get(row.runId!)!.trigger, 'inbox');
  await p.stop();
});

test('fila de entrada: resultado "ignorado" fica ignorado com o motivo; automação desligada também', async () => {
  const p = await mk([msgAuto(async () => ({ status: 'ignored', summary: { motivo: 'não é paciente' } }))]);
  const a = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { messageId: 'a', texto: 'x' } });
  p.inboxWorker.tick();
  await until(() => p.inbox.get(a.id)!.status === 'ignored');
  assert.equal(p.inbox.get(a.id)!.reason, 'não é paciente');

  p.settings.setEnabled('recebe-msg', false);
  const b = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { messageId: 'b', texto: 'x' } });
  p.inboxWorker.tick();
  await until(() => p.inbox.get(b.id)!.status === 'ignored');
  assert.equal(p.inbox.get(b.id)!.reason, 'Automação desligada');
  await p.stop();
});

test('fila de entrada: falha tenta de novo e esgota; depois de recuperar, conclui', async () => {
  let n = 0;
  const p = await mk([msgAuto(async () => { n++; if (n < 3) throw new Error('CRM fora do ar'); })]);
  const ok = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { messageId: 'a', texto: 'x' } });
  for (let i = 0; i < 40 && p.inbox.get(ok.id)!.status !== 'done'; i++) { p.inboxWorker.tick(); await wait(15); }
  assert.equal(p.inbox.get(ok.id)!.status, 'done');
  assert.equal(n, 3);
  assert.equal(p.inbox.get(ok.id)!.attempts, 3);

  n = -100; // sempre falha
  const bad = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { messageId: 'b', texto: 'x' } });
  for (let i = 0; i < 60 && p.inbox.get(bad.id)!.status !== 'failed'; i++) { p.inboxWorker.tick(); await wait(15); }
  const row = p.inbox.get(bad.id)!;
  assert.equal(row.status, 'failed');
  assert.match(row.reason!, /Falhou após 3 tentativa\(s\): CRM fora do ar/);
  assert.equal(p.runs.list({ status: 'failed' }).length, 3 + 2, '3 tentativas da 2ª entrada + 2 falhas da 1ª');
  await p.stop();
});

test('fila de entrada: payload inválido falha direto (sem retry) e deixa execução "falhou" para investigar', async () => {
  const p = await mk([msgAuto(async () => {})]);
  const r = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { formato: 'estranho' } });
  p.inboxWorker.tick();
  await until(() => p.inbox.get(r.id)!.status === 'failed');
  assert.equal(p.inbox.get(r.id)!.attempts, 1);
  assert.match(p.inbox.get(r.id)!.reason!, /Entrada inválida: messageId/);
  assert.equal(p.runs.list({ status: 'failed' }).length, 1);
  await p.stop();
});

test('fila de entrada: ocupado (concorrência "reject") não gasta tentativa', async () => {
  let release!: () => void;
  const gate = new Promise<void>((x) => (release = x));
  const a = defineAutomation({
    id: 'recebe-msg', name: 'R', version: '1', input: z.object({ messageId: z.string() }),
    concurrency: { key: () => 'conversa' },
    triggers: { inbound: { maxAttempts: 1 } },
    async run(ctx) { if (ctx.input.messageId === '1') await gate; },
  });
  const p = await mk([a]);
  const m1 = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { messageId: '1' } });
  const m2 = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { messageId: '2' } });
  p.inboxWorker.tick();
  await until(() => p.inbox.get(m2.id)!.reason === 'Ocupado: aguardando a execução anterior');
  assert.equal(p.inbox.get(m2.id)!.status, 'pending');
  assert.equal(p.inbox.get(m2.id)!.attempts, 0, 'tentativa devolvida');
  release();
  await until(() => p.inbox.get(m1.id)!.status === 'done');
  await p.stop();
});

// ───────────── rotas HTTP ─────────────

async function serve(p: Awaited<ReturnType<typeof mk>>, webhookSecret = 's3cret') {
  const server = createApp({ platform: p, webhookSecret });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => server.close() };
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('rotas: /health aberto; /webhook e /jobs exigem segredo; validação 400; conflito 409; formato legado do job', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const auto = defineAutomation({
    id: 'avulsa', name: 'A', version: '1',
    input: z.object({ conta_id: z.string(), prontuario: z.string(), api_token: z.string(), dry_run: z.boolean().optional() }),
    secretInputs: ['api_token'],
    scopeOf: (i) => i.conta_id,
    concurrency: { key: (i) => i.input.conta_id },
    triggers: { webhooks: [{ path: 'importacao-x', map: (b) => { if (b.tipo === 'errado') throw new ValidationError('tipo não corresponde'); return { ...b, prontuario: 'x' }; } }, { path: 'sync' }] },
    async run() { await gate; return { summary: { sincronizados: 7 } }; },
  });
  const p = await mk([auto]);
  const { base, close } = await serve(p);
  const body = { conta_id: 'c1', api_token: '\tTOKEN-LONGO-123 ', dry_run: true };

  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await post(base + '/webhook/importacao-x', body)).status, 401);
  assert.equal((await post(base + '/webhook/importacao-x', body, { 'x-webhook-secret': 'errado' })).status, 401);
  const H = { 'x-webhook-secret': 's3cret' };
  assert.equal((await post(base + '/webhook/nao-existe', body, H)).status, 404);
  assert.equal((await post(base + '/webhook/importacao-x', 'isso não é json', H)).status, 400);
  assert.equal((await post(base + '/webhook/importacao-x', [1, 2], H)).status, 400);
  assert.equal((await post(base + '/webhook/importacao-x', { ...body, tipo: 'errado' }, H)).status, 400);
  assert.equal((await post(base + '/webhook/importacao-x', { conta_id: 'c1' }, H)).status, 400);

  const r1 = await post(base + '/webhook/importacao-x', body, H);
  assert.equal(r1.status, 202);
  const j1 = (await r1.json()) as { jobId: string; prontuario: string; status: string };
  assert.equal(j1.prontuario, 'x');
  const r2 = await post(base + '/webhook/importacao-x', body, H);
  assert.equal(r2.status, 409);
  assert.equal(((await r2.json()) as { jobId: string }).jobId, j1.jobId);
  assert.equal((await post(base + '/sync', { ...body, prontuario: 'x' }, H)).status, 409); // mesma conta, via /sync

  assert.equal((await fetch(`${base}/jobs/${j1.jobId}`)).status, 401);
  const running = (await (await fetch(`${base}/jobs/${j1.jobId}`, { headers: H })).json()) as Record<string, unknown>;
  assert.equal(running.status, 'running');
  assert.equal(running.contaId, 'c1');
  assert.equal(running.dryRun, true);

  release();
  await until(() => p.runs.get(j1.jobId)!.status === 'ok');
  const done = (await (await fetch(`${base}/jobs/${j1.jobId}`, { headers: H })).json()) as { status: string; report: unknown };
  assert.equal(done.status, 'ok');
  assert.deepEqual(done.report, { sincronizados: 7 });
  assert.equal((await fetch(`${base}/jobs/inexistente`, { headers: H })).status, 404);
  assert.ok(!JSON.stringify(p.runs.get(j1.jobId)).includes('TOKEN-LONGO-123'), 'segredo não vai para o banco');
  close();
  await p.stop();
});

test('rotas: /hooks autentica pelo token da automação, guarda ANTES de responder, deduplica e respeita liga/desliga', async () => {
  const vistos: string[] = [];
  const p = await mk([msgAuto(async (ctx) => { vistos.push(ctx.input.messageId); })]);
  const st = p.settings.ensure('recebe-msg');
  const { base, close } = await serve(p);
  const url = `${base}/hooks/recebe-msg/${st.webhookToken}`;
  const msg = { messageId: 'm-1', texto: 'oi' };

  // sem WEBHOOK_SECRET: o token da automação é a autenticação
  assert.equal((await post(`${base}/hooks/recebe-msg/token-errado`, msg)).status, 404);
  assert.equal((await post(`${base}/hooks/nao-existe/${st.webhookToken}`, msg)).status, 404);
  assert.equal((await post(url, 'lixo')).status, 400);

  const r1 = await post(url, msg);
  assert.equal(r1.status, 202);
  const { inboxId } = (await r1.json()) as { inboxId: number };
  assert.ok(p.inbox.get(inboxId), 'gravado');
  await until(() => p.inbox.get(inboxId)!.status === 'done');
  assert.deepEqual(vistos, ['m-1']);

  const dup = await post(url, msg); // o CRM reenviou a mesma mensagem
  assert.equal(dup.status, 200);
  assert.equal(((await dup.json()) as { status: string }).status, 'duplicate');
  await wait(50);
  assert.deepEqual(vistos, ['m-1'], 'não processa duas vezes');

  p.settings.setEnabled('recebe-msg', false);
  const off = await post(url, { messageId: 'm-2', texto: 'oi' });
  assert.equal(off.status, 200);
  const offBody = (await off.json()) as { status: string; inboxId: number };
  assert.equal(offBody.status, 'ignored');
  assert.equal(p.inbox.list({ status: 'ignored' }).length, 1, 'fica registrado que chegou');
  assert.equal(p.inbox.get(offBody.inboxId)!.reason, 'Automação desligada');
  await wait(50);
  assert.deepEqual(vistos, ['m-1']);
  close();
  await p.stop();
});

test('rotas: TODA automação tem webhook, mesmo sem declarar "triggers.inbound"; o corpo vira a entrada', async () => {
  const vistos: unknown[] = [];
  const so = defineAutomation({ id: 'so-cron', name: 'S', version: '1', input: z.object({ x: z.number() }), triggers: { schedule: true }, async run(ctx) { vistos.push(ctx.input); } });
  const p = await mk([so]);
  const { base, close } = await serve(p);
  const url = `${base}/hooks/so-cron/${p.settings.ensure('so-cron').webhookToken}`;
  const r = await post(url, { x: 7 });
  assert.equal(r.status, 202);
  const { inboxId } = (await r.json()) as { inboxId: number };
  await until(() => p.inbox.get(inboxId)!.status === 'done');
  assert.deepEqual(vistos, [{ x: 7 }]);
  assert.equal(p.runs.list()[0]!.trigger, 'inbox');
  close();
  await p.stop();
});

test('rotas: token errado e automação inexistente respondem 404 IDÊNTICO (não revela o que existe)', async () => {
  const p = await mk([msgAuto(async () => {})]);
  const { base, close } = await serve(p);
  const token = p.settings.ensure('recebe-msg').webhookToken;
  const a = await post(`${base}/hooks/recebe-msg/${'0'.repeat(token.length)}`, { messageId: 'a', texto: 'x' });
  const b = await post(`${base}/hooks/nao-existe/${token}`, { messageId: 'a', texto: 'x' });
  assert.equal(a.status, 404);
  assert.equal(b.status, 404);
  assert.equal(await a.text(), await b.text());
  assert.equal(p.inbox.count(), 0, 'nada foi gravado');
  close();
  await p.stop();
});

test('rotas: girar o token invalida o anterior', async () => {
  const p = await mk([msgAuto(async () => {})]);
  const { base, close } = await serve(p);
  const antigo = p.settings.ensure('recebe-msg').webhookToken;
  const novo = p.settings.rotateToken('recebe-msg').webhookToken;
  assert.notEqual(antigo, novo);
  assert.equal((await post(`${base}/hooks/recebe-msg/${antigo}`, { messageId: 'a', texto: 'x' })).status, 404);
  assert.equal((await post(`${base}/hooks/recebe-msg/${novo}`, { messageId: 'a', texto: 'x' })).status, 202);
  close();
  await p.stop();
});

test('fila de entrada: "inbound.map" transforma o corpo; ValidationError do map falha sem retry', async () => {
  const vistos: unknown[] = [];
  const auto = defineAutomation({
    id: 'mapeada', name: 'M', version: '1',
    input: z.object({ prontuario: z.string() }),
    triggers: {
      inbound: {
        maxAttempts: 3, retryDelayMs: 1,
        map: (raw) => {
          const b = raw as { tipo?: string };
          if (!b.tipo) throw new ValidationError('tipo é obrigatório');
          return { prontuario: b.tipo.toLowerCase() };
        },
      },
    },
    async run(ctx) { vistos.push(ctx.input.prontuario); },
  });
  const p = await mk([auto]);
  const ok = p.inbox.enqueue({ automationId: 'mapeada', payload: { tipo: 'FEEGOW' } });
  const bad = p.inbox.enqueue({ automationId: 'mapeada', payload: { outro: 1 } });
  p.inboxWorker.tick();
  await until(() => p.inbox.get(ok.id)!.status === 'done' && p.inbox.get(bad.id)!.status === 'failed');
  assert.deepEqual(vistos, ['feegow']);
  const row = p.inbox.get(bad.id)!;
  assert.equal(row.attempts, 1, 'repetir não adianta');
  assert.match(row.reason!, /Entrada inválida: tipo é obrigatório/);
  assert.equal(p.runs.list({ status: 'failed' }).length, 1, 'fica uma execução "falhou" para investigar');
  await p.stop();
});

test('boot: recuperação marca execuções penduradas como interrompidas e recoloca entradas na fila', async () => {
  const p = await mk([msgAuto(async () => {})]);
  p.runs.create({ id: 'pendurada', automationId: 'recebe-msg', trigger: 'inbox' });
  p.runs.setRunning('pendurada');
  const e = p.inbox.enqueue({ automationId: 'recebe-msg', payload: { messageId: 'x', texto: 'x' } });
  p.inbox.claim(1); // ficou "processing" quando o processo caiu
  p.start();
  assert.equal(p.runs.get('pendurada')!.status, 'interrupted');
  await until(() => p.inbox.get(e.id)!.status === 'done'); // voltou para a fila e foi processada
  await p.stop();
});
