import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { RetryingHttpClient } from '../src/http.js';
import { silentLogger } from '../src/logger.js';
import { defineAutomation, type AutomationDef } from '../src/platform/automation.js';
import { DB } from '../src/platform/db.js';
import { ConflictError, Engine, ValidationError } from '../src/platform/engine.js';
import { Registry } from '../src/platform/registry.js';
import { RunsStore, StateStore } from '../src/platform/stores.js';
import type { HttpClient } from '../src/types.js';
import { FakePainel } from './helpers.js';

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

function setup(defs: AutomationDef[], opts: { maxConcurrent?: number; makeHttp?: (onAttempt: any) => HttpClient; painel?: FakePainel | null } = {}) {
  const db = new DB(':memory:');
  const runs = new RunsStore(db);
  const state = new StateStore(db);
  const registry = new Registry();
  defs.forEach((d) => registry.register({ webhooks: [{ path: d.id }], ...d }));
  const painel = opts.painel === undefined ? new FakePainel() : opts.painel;
  const engine = new Engine({
    runs, state, painel: painel ?? undefined, registry, log: silentLogger,
    makeHttp: opts.makeHttp ?? (() => ({ request: async () => ({ status: 200, json: {} }) })),
    maxConcurrent: opts.maxConcurrent ?? 8,
  });
  return { db, runs, state, registry, engine, painel };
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
  const f = await engine.start({ automationId: 'ign', trigger: 'webhook' }).done;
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
  const a = engine.start({ automationId: 'seq', trigger: 'webhook', input: { n: '1' } });
  const b = engine.start({ automationId: 'seq', trigger: 'webhook', input: { n: '2' } });
  const c = engine.start({ automationId: 'seq', trigger: 'webhook', input: { n: '3' } });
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

test('timeout: marca failed mesmo se a automação ignora o sinal', async () => {
  const stuck = defineAutomation({ id: 'trava', name: 'T', version: '1', timeoutMs: 40, async run() { await new Promise(() => undefined); } });
  const { engine } = setup([stuck]);
  const f = await engine.start({ automationId: 'trava', trigger: 'manual' }).done;
  assert.equal(f.status, 'failed');
  assert.match(f.error!, /Tempo limite/);
  assert.equal(engine.activeRuns(), 0);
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

test('ctx.conta(): lê a conta no painel, censura os tokens e falha com mensagem clara', async () => {
  const usa = defineAutomation({
    id: 'usa-conta', name: 'U', version: '1',
    input: z.object({ conta_id: z.string(), automation_id: z.string().optional() }),
    scopeOf: (i) => i.conta_id,
    async run(ctx) {
      const c = await ctx.conta(ctx.input.automation_id);
      ctx.log.info(`vou usar ${c.apiToken} e ${c.crmToken} e ${c.variables.botkey}`);
      return { summary: { prontuario: c.prontuario, variaveis: c.variables } };
    },
  });
  const painel = new FakePainel().conta('c1', { prontuario: 'feegow', apiToken: 'token_prontuario_sintetico', crmToken: 'token_crm_sintetico', variables: { dias: '30', botkey: 'segredo_da_variavel' } });
  const { engine, runs } = setup([usa], { painel });

  const ok = await engine.start({ automationId: 'usa-conta', trigger: 'manual', input: { conta_id: 'c1', automation_id: 'a-1' } }).done;
  assert.equal(ok.status, 'ok');
  assert.equal(ok.scope, 'c1');
  assert.equal(ok.trigger, 'manual');
  assert.deepEqual(ok.summary, { prontuario: 'feegow', variaveis: { dias: '30', botkey: '[censurado]' } });
  assert.deepEqual(painel.calls.at(-1), { contaId: 'c1', automationId: 'a-1' });
  const ev = JSON.stringify(runs.events(ok.id));
  assert.ok(!ev.includes('token_prontuario_sintetico') && !ev.includes('token_crm_sintetico'), 'tokens lidos do painel são censurados');
  assert.ok(!ev.includes('segredo_da_variavel'), 'variáveis com nome de segredo (como no Vault do painel) são censuradas');
  assert.match(ev, /\b30\b|dias/);
  assert.match(ev, /Buscar a configuração da conta no painel/);

  const semConta = await engine.start({ automationId: 'usa-conta', trigger: 'manual', input: { conta_id: 'nao-existe' } }).done;
  assert.equal(semConta.status, 'failed');
  assert.match(semConta.error!, /não tem configuração salva no painel/);

  painel.fail = new Error('Supabase fora do ar');
  const fora = await engine.start({ automationId: 'usa-conta', trigger: 'manual', input: { conta_id: 'c1' } }).done;
  assert.match(fora.error!, /Supabase fora do ar/);

  const { engine: e2 } = setup([usa], { painel: null });
  const semPainel = await e2.start({ automationId: 'usa-conta', trigger: 'manual', input: { conta_id: 'c1' } }).done;
  assert.match(semPainel.error!, /PAINEL_SUPABASE_URL/);
});

test('estado persistente: por automação e conta, sobrevive entre execuções, isolado entre contas', async () => {
  const cont = defineAutomation({
    id: 'contador', name: 'C', version: '1',
    async run(ctx) { const n = (ctx.state.get<number>('n') ?? 0) + 1; ctx.state.set('n', n); return { summary: { n } }; },
  });
  const { engine } = setup([cont]);
  const run = async (scope?: string) => (await engine.start({ automationId: 'contador', scope, trigger: 'manual' }).done).summary as { n: number };
  assert.equal((await run('a1')).n, 1);
  assert.equal((await run('a1')).n, 2);
  assert.equal((await run('b1')).n, 1);
  assert.equal((await run()).n, 1, 'sem conta tem estado próprio');
});

test('record(): registra execução que não rodou (ignorada/falha) para aparecer na interface', () => {
  const { engine, runs } = setup([basic]);
  const r = engine.record({ automationId: 'basica', scope: 'c1', trigger: 'schedule' }, 'ignored', 'A execução anterior ainda estava em andamento');
  assert.equal(r.status, 'ignored');
  assert.match(runs.events(r.id)[0]!.message, /anterior/);
});
