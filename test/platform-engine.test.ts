import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { RetryingHttpClient } from '../src/http.js';
import { silentLogger } from '../src/logger.js';
import { defineAutomation, type AutomationDef } from '../src/platform/automation.js';
import { deriveKey } from '../src/platform/crypto.js';
import { DB } from '../src/platform/db.js';
import { ConflictError, Engine, ValidationError } from '../src/platform/engine.js';
import { Registry } from '../src/platform/registry.js';
import { ConnectionsStore, InstancesStore, RunsStore, StateStore } from '../src/platform/stores.js';
import type { HttpClient } from '../src/types.js';

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function setup(defs: AutomationDef[], opts: { maxConcurrent?: number; makeHttp?: (onAttempt: any) => HttpClient } = {}) {
  const db = new DB(':memory:');
  const runs = new RunsStore(db);
  const instances = new InstancesStore(db);
  const connections = new ConnectionsStore(db, deriveKey('chave-mestra-de-teste-bem-comprida-1'));
  const state = new StateStore(db);
  const registry = new Registry();
  defs.forEach((d) => registry.register(d));
  const engine = new Engine({
    runs, instances, connections, state, registry, log: silentLogger,
    makeHttp: opts.makeHttp ?? (() => ({ request: async () => ({ status: 200, json: {} }) })),
    maxConcurrent: opts.maxConcurrent ?? 8,
  });
  return { db, runs, instances, connections, state, registry, engine };
}

const basic = defineAutomation({
  id: 'basica',
  name: 'Básica',
  version: '1.2.0',
  input: z.object({ nome: z.string(), api_token: z.string().optional() }),
  secretInputs: ['api_token'],
  async run(ctx) {
    ctx.log.info('olá', { quem: ctx.input.nome });
    await ctx.step('Etapa A', async () => ctx.log.info('dentro da etapa'));
    ctx.item('1', 'ok', { label: 'Maria Souza', detail: '38999566564' });
    ctx.item('2', 'failed', { label: 'João', error: 'HTTP 400' });
    ctx.item('3', 'skipped', { label: 'Sem fone', error: 'sem telefone' });
    ctx.progress(3, 3);
    return { status: 'partial', summary: { processados: 3 } };
  },
});

test('execução completa: status, versão, resumo, contadores, linha do tempo e itens', async () => {
  const { engine, runs } = setup([basic]);
  const { run, done } = engine.start({ automationId: 'basica', trigger: 'manual', input: { nome: 'Ana' } });
  assert.equal(run.status, 'queued');
  const final = await done;
  assert.equal(final.status, 'partial');
  assert.equal(final.automationVersion, '1.2.0');
  assert.deepEqual(final.summary, { processados: 3 });
  assert.deepEqual([final.itemsOk, final.itemsFailed, final.itemsSkipped], [1, 1, 1]);
  assert.ok(final.startedAt && final.finishedAt);
  assert.deepEqual(final.progress, { done: 3, total: 3 });
  const msgs = runs.events(run.id).map((e) => `${e.kind}:${e.message}`);
  assert.ok(msgs.some((m) => m.startsWith('system:Execução iniciada')));
  assert.ok(msgs.includes('log:olá') && msgs.includes('step:▶ Etapa A'));
  assert.ok(msgs.some((m) => m.startsWith('step:✔ Etapa A')));
  assert.equal(runs.events(run.id).find((e) => e.message === 'dentro da etapa')!.step, 'Etapa A');
  assert.equal(runs.searchItems('Souza')[0]!.key, '1');
});

test('segredo de entrada: nem no input gravado, nem nos eventos, nem no resumo', async () => {
  const leaky = defineAutomation({
    id: 'vaza',
    name: 'Vaza',
    version: '1',
    input: z.object({ api_token: z.string() }),
    secretInputs: ['api_token'],
    async run(ctx) {
      ctx.log.info(`usando ${ctx.input.api_token} agora`, { header: { Authorization: ctx.input.api_token } });
      ctx.item('x', 'failed', { error: `erro com ${ctx.input.api_token}` });
      return { summary: { eco: ctx.input.api_token } };
    },
  });
  const { engine, runs, db } = setup([leaky]);
  const { run, done } = engine.start({ automationId: 'vaza', trigger: 'webhook', input: { api_token: 'TOKEN-ULTRA-SECRETO' } });
  await done;
  const everything = JSON.stringify([runs.get(run.id), runs.events(run.id), runs.items(run.id), db.all('SELECT * FROM events_fts')]);
  assert.ok(!everything.includes('TOKEN-ULTRA-SECRETO'), 'segredo vazou');
  assert.ok(everything.includes('censurado'));
});

test('entrada inválida: ValidationError com o campo, nenhuma execução criada', () => {
  const { engine, runs } = setup([basic]);
  assert.throws(() => engine.start({ automationId: 'basica', trigger: 'manual', input: {} }), (e: unknown) => e instanceof ValidationError && /nome/.test((e as Error).message));
  assert.throws(() => engine.start({ automationId: 'nao-existe', trigger: 'manual' }), /não existe/);
  assert.equal(runs.list().length, 0);
});

test('falha: status failed, erro registrado com stack, itens e eventos preservados', async () => {
  const boom = defineAutomation({
    id: 'boom',
    name: 'Boom',
    version: '1',
    async run(ctx) {
      ctx.log.info('antes');
      await ctx.step('Chamar API', async () => {
        throw new Error('API caiu');
      });
    },
  });
  const { engine, runs } = setup([boom]);
  const { run, done } = engine.start({ automationId: 'boom', trigger: 'schedule' });
  const f = await done;
  assert.equal(f.status, 'failed');
  assert.equal(f.error, 'API caiu');
  const ev = runs.events(run.id);
  assert.ok(ev.some((e) => e.level === 'error' && e.message.startsWith('✖ Chamar API: API caiu')));
  assert.ok(ev.some((e) => e.level === 'error' && e.message === 'Falhou: API caiu' && (e.data as { stack?: string }).stack));
});

test('resultado "ignorado" (nada a fazer)', async () => {
  const ign = defineAutomation({ id: 'ign', name: 'I', version: '1', async run() { return { status: 'ignored', summary: { motivo: 'não é paciente' } }; } });
  const { engine } = setup([ign]);
  const f = await engine.start({ automationId: 'ign', trigger: 'inbox' }).done;
  assert.equal(f.status, 'ignored');
});

test('concorrência "reject": segunda é recusada com o id da primeira; depois de terminar, libera', async () => {
  const gate = deferred();
  const slow = defineAutomation({
    id: 'lenta', name: 'L', version: '1',
    input: z.object({ clinica: z.string() }),
    concurrency: { key: (i) => i.input.clinica },
    async run() { await gate.promise; },
  });
  const { engine } = setup([slow]);
  const a = engine.start({ automationId: 'lenta', trigger: 'webhook', input: { clinica: 'x' } });
  assert.throws(() => engine.start({ automationId: 'lenta', trigger: 'webhook', input: { clinica: 'x' } }), (e: unknown) => e instanceof ConflictError && e.runId === a.run.id);
  engine.start({ automationId: 'lenta', trigger: 'webhook', input: { clinica: 'y' } }); // outra chave: ok
  gate.resolve();
  await a.done;
  engine.start({ automationId: 'lenta', trigger: 'webhook', input: { clinica: 'x' } }); // liberou
});

test('concorrência "queue": executa em sequência, na ordem de chegada', async () => {
  const order: string[] = [];
  const gate = deferred();
  const seq = defineAutomation({
    id: 'seq', name: 'S', version: '1',
    input: z.object({ n: z.string() }),
    concurrency: { key: () => 'mesma-conversa', onConflict: 'queue' },
    async run(ctx) { order.push(`início ${ctx.input.n}`); if (ctx.input.n === '1') await gate.promise; order.push(`fim ${ctx.input.n}`); },
  });
  const { engine } = setup([seq]);
  const a = engine.start({ automationId: 'seq', trigger: 'inbox', input: { n: '1' } });
  const b = engine.start({ automationId: 'seq', trigger: 'inbox', input: { n: '2' } });
  const c = engine.start({ automationId: 'seq', trigger: 'inbox', input: { n: '3' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ['início 1']);
  assert.equal((await Promise.resolve(b.run)).status, 'queued');
  gate.resolve();
  await Promise.all([a.done, b.done, c.done]);
  assert.deepEqual(order, ['início 1', 'fim 1', 'início 2', 'fim 2', 'início 3', 'fim 3']);
});

test('limite global de execuções simultâneas', async () => {
  let running = 0;
  let peak = 0;
  const gate = deferred();
  const w = defineAutomation({ id: 'espera-todos', name: 'W', version: '1', async run() { running++; peak = Math.max(peak, running); await gate.promise; running--; } });
  const { engine } = setup([w], { maxConcurrent: 2 });
  const all = [1, 2, 3, 4, 5].map(() => engine.start({ automationId: 'espera-todos', trigger: 'manual' }));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(peak, 2);
  gate.resolve();
  const finals = await Promise.all(all.map((a) => a.done));
  assert.ok(finals.every((f) => f.status === 'ok'));
  assert.equal(peak, 2);
});

test('timeout: marca failed mesmo se a automação ignora o sinal; trava e vaga ficam presas até o código parar de verdade', async () => {
  const gate = deferred();
  let effects = 0;
  const stuck = defineAutomation({
    id: 'trava', name: 'T', version: '1', timeoutMs: 40,
    concurrency: { key: () => 'clinica', onConflict: 'reject' },
    async run() { await gate.promise; effects++; },
  });
  const { engine } = setup([stuck], { maxConcurrent: 1 });
  const first = engine.start({ automationId: 'trava', trigger: 'manual' });
  const f = await first.done;
  assert.equal(f.status, 'failed');
  assert.match(f.error!, /Tempo limite/);
  // o código ainda roda: ninguém com a mesma chave pode começar (antes: rodavam dois ao mesmo tempo)
  assert.equal(engine.activeRuns(), 1);
  assert.throws(() => engine.start({ automationId: 'trava', trigger: 'manual' }), (e: unknown) => e instanceof ConflictError && e.runId === first.run.id);
  gate.resolve();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(effects, 1);
  assert.equal(engine.activeRuns(), 0);
  gate.resolve();
  const again = engine.start({ automationId: 'trava', trigger: 'manual' });
  assert.equal((await again.done).status, 'ok');
});

test('cancelar: em andamento vira "cancelled"; na fila também', async () => {
  const gate = deferred();
  const c = defineAutomation({
    id: 'canc', name: 'C', version: '1',
    concurrency: { key: () => 'k', onConflict: 'queue' },
    async run(ctx) { await ctx.sleep(10_000); await gate.promise; },
  });
  const { engine } = setup([c]);
  const a = engine.start({ automationId: 'canc', trigger: 'manual' });
  const b = engine.start({ automationId: 'canc', trigger: 'manual' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(engine.cancel(b.run.id), true);
  assert.equal(engine.cancel(a.run.id), true);
  assert.equal((await a.done).status, 'cancelled');
  assert.equal((await b.done).status, 'cancelled');
  assert.equal(engine.cancel(a.run.id), false);
});

test('shutdown: execuções em andamento ficam "interrupted" e novas são recusadas', async () => {
  const w = defineAutomation({ id: 'sd', name: 'SD', version: '1', async run(ctx) { await ctx.sleep(60_000); } });
  const { engine } = setup([w]);
  const a = engine.start({ automationId: 'sd', trigger: 'manual' });
  await new Promise((r) => setTimeout(r, 10));
  await engine.shutdown(1000);
  assert.equal((await a.done).status, 'interrupted');
  assert.throws(() => engine.start({ automationId: 'sd', trigger: 'manual' }), /encerrando/);
});

test('ctx.http registra cada tentativa; sucesso silenciado em clientes "quietos"; erro guarda corpo e requisição', async () => {
  let n = 0;
  const fakeFetch = (async () => {
    n++;
    return n === 1 ? new Response('{"erro":"instável"}', { status: 503 }) : n === 2 ? new Response('{"ok":true}', { status: 200 }) : new Response('{"msg":"telefone inválido"}', { status: 400 });
  }) as unknown as typeof fetch;
  const makeHttp = (onAttempt: any) => new RetryingHttpClient({ maxRetries: 2, baseMs: 1, maxMs: 2 }, { fetch: fakeFetch, sleep: async () => undefined, onAttempt });
  const calls = defineAutomation({
    id: 'chama', name: 'Ch', version: '1',
    async run(ctx) {
      await ctx.http.request({ url: 'https://api.exemplo.test/v1/pacientes?token=SEGREDO123&pagina=1' });
      const quiet = ctx.newHttp({ logSuccess: false });
      await assert.rejects(quiet.request({ method: 'POST', url: 'https://crm.test/contato', body: { nome: 'João', telefone: '123' } }));
    },
  });
  const { engine, runs } = setup([calls], { makeHttp });
  const { run, done } = engine.start({ automationId: 'chama', trigger: 'manual' });
  assert.equal((await done).status, 'ok');
  const http = runs.events(run.id, { kind: 'http' });
  assert.deepEqual(http.map((e) => e.level), ['warn', 'info', 'error']);
  assert.match(http[0]!.message, /GET api\.exemplo\.test\/v1\/pacientes → 503/);
  assert.match(http[1]!.message, /→ 200 \(\d+ms, tentativa 2\)/);
  assert.ok(!JSON.stringify(http).includes('SEGREDO123'), 'parâmetro sensível censurado na URL');
  const fail = http[2]!.data as { response: string; request: string; status: number };
  assert.equal(fail.status, 400);
  assert.match(fail.response, /telefone inválido/);
  assert.match(fail.request, /"nome":"João"/);
});

test('conexões: papel declarado, sistema validado, segredo censurado depois de lido', async () => {
  const usa = defineAutomation({
    id: 'usa-conexao', name: 'U', version: '1',
    connections: { crm: { systems: ['infinitecrm'] }, extra: { systems: ['feegow'], optional: true } },
    async run(ctx) {
      const c = ctx.connection('crm');
      ctx.log.info(`vou usar o token ${c.secrets.token}`);
      assert.equal(ctx.tryConnection('extra'), undefined);
      return { summary: { sistema: c.system, base: c.config.baseUrl } };
    },
  });
  const { engine, runs, connections, instances } = setup([usa]);
  connections.create({ id: 'crm-x', system: 'infinitecrm', name: 'CRM X', secrets: { token: 'credencial_sintetica_super_secreta' }, config: { baseUrl: 'https://crm.test' } });
  connections.create({ id: 'feegow-x', system: 'feegow', name: 'FG', secrets: { token: 'x' } });
  instances.create({ id: 'inst-ok', automationId: 'usa-conexao', name: 'ok', connections: { crm: 'crm-x' } });
  instances.create({ id: 'inst-errada', automationId: 'usa-conexao', name: 'errada', connections: { crm: 'feegow-x' } });
  instances.create({ id: 'inst-sem', automationId: 'usa-conexao', name: 'sem' });

  const ok = await engine.start({ automationId: 'usa-conexao', instanceId: 'inst-ok', trigger: 'manual' }).done;
  assert.equal(ok.status, 'ok');
  assert.deepEqual(ok.summary, { sistema: 'infinitecrm', base: 'https://crm.test' });
  assert.ok(!JSON.stringify(runs.events(ok.id)).includes('credencial_sintetica_super_secreta'));

  const errada = await engine.start({ automationId: 'usa-conexao', instanceId: 'inst-errada', trigger: 'manual' }).done;
  assert.match(errada.error!, /aceita: infinitecrm/);
  const sem = await engine.start({ automationId: 'usa-conexao', instanceId: 'inst-sem', trigger: 'manual' }).done;
  assert.match(sem.error!, /não tem a conexão "crm"/);
  const avulsa = await engine.start({ automationId: 'usa-conexao', trigger: 'webhook' }).done;
  assert.match(avulsa.error!, /sem instância/);
});

test('estado persistente: por instância, sobrevive entre execuções, isolado entre instâncias', async () => {
  const cont = defineAutomation({
    id: 'contador', name: 'C', version: '1',
    async run(ctx) { const n = (ctx.state.get<number>('n') ?? 0) + 1; ctx.state.set('n', n); return { summary: { n } }; },
  });
  const { engine, instances } = setup([cont]);
  instances.create({ id: 'a1', automationId: 'contador', name: 'A' });
  instances.create({ id: 'b1', automationId: 'contador', name: 'B' });
  const run = async (id?: string) => (await engine.start({ automationId: 'contador', instanceId: id, trigger: 'manual' }).done).summary as { n: number };
  assert.equal((await run('a1')).n, 1);
  assert.equal((await run('a1')).n, 2);
  assert.equal((await run('b1')).n, 1);
  assert.equal((await run()).n, 1, 'avulsa tem estado próprio');
});

test('config da instância é validada com zod', () => {
  const comCfg = defineAutomation({ id: 'cfg', name: 'Cfg', version: '1', config: z.object({ horas: z.number().min(1) }), async run() {} });
  const { engine, instances } = setup([comCfg]);
  instances.create({ id: 'i1', automationId: 'cfg', name: 'i', config: { horas: 0 } });
  assert.throws(() => engine.start({ automationId: 'cfg', instanceId: 'i1', trigger: 'manual' }), /Configuração da instância inválida: horas/);
  instances.create({ id: 'i2', automationId: 'cfg', name: 'i', config: { horas: 2 } });
  engine.start({ automationId: 'cfg', instanceId: 'i2', trigger: 'manual' });
  instances.create({ id: 'i3', automationId: 'basica', name: 'x' });
  assert.throws(() => engine.start({ automationId: 'cfg', instanceId: 'i3', trigger: 'manual' }), /outra automação/);
});

test('record(): registra execução que não rodou (ignorada/falha) para aparecer na interface', () => {
  const { engine, runs } = setup([basic]);
  const r = engine.record({ automationId: 'basica', trigger: 'schedule' }, 'ignored', 'A execução anterior ainda estava em andamento');
  assert.equal(r.status, 'ignored');
  assert.match(runs.events(r.id)[0]!.message, /anterior/);
});
