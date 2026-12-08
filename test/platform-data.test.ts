import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveKey, open, seal } from '../src/platform/crypto.js';
import { DB, ftsQuery } from '../src/platform/db.js';
import { MIGRATIONS } from '../src/platform/migrations.js';
import { Redactor } from '../src/platform/redact.js';
import { ConnectionsStore, InboxStore, SettingsStore, purgeOlderThan, RunsStore, StateStore } from '../src/platform/stores.js';

const KEY = deriveKey('uma-chave-mestra-de-teste-bem-longa-123');
const mk = () => {
  const db = new DB(':memory:');
  return { db, conns: new ConnectionsStore(db, KEY), settings: new SettingsStore(db), runs: new RunsStore(db), inbox: new InboxStore(db), state: new StateStore(db) };
};
const DAY = 86_400_000;

test('cripto: ida e volta, adulteração e chave errada são rejeitadas', () => {
  const blob = seal(KEY, '{"token":"abc"}');
  assert.equal(open(KEY, blob), '{"token":"abc"}');
  assert.notEqual(seal(KEY, 'x').toString('hex'), seal(KEY, 'x').toString('hex'), 'IV aleatório');
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
  assert.throws(() => open(KEY, tampered));
  assert.throws(() => open(deriveKey('outra-chave-mestra-bem-longa-45678'), blob));
  assert.throws(() => deriveKey('curta'), /24 caracteres/);
});

test('redactor: por nome de campo e por valor, em objetos e URLs', () => {
  const r = new Redactor(['super-token-123']);
  assert.deepEqual(r.deep({ Authorization: 'Bearer x', nome: 'Ana', aninhado: { api_token: 'zzz', texto: 'usa super-token-123 aqui' } }), {
    Authorization: '[censurado]',
    nome: 'Ana',
    aninhado: { api_token: '[censurado]', texto: 'usa [censurado] aqui' },
  });
  assert.equal(r.url('https://x.test/a?data=1&token=abc'), 'https://x.test/a?data=1&token=%5Bcensurado%5D');
  r.add('curto'); // < 6 caracteres: ignorado para não censurar palavras comuns
  assert.equal(r.text('curto continua'), 'curto continua');
});

test('ftsQuery: texto livre vira consulta segura', () => {
  assert.equal(ftsQuery('(38) 99956-6564'), '("38999566564"*) OR ("38"* "99956"* "6564"*)');
  assert.equal(ftsQuery('38999566564'), '"38999566564"*');
  assert.equal(ftsQuery('pedido 12 34'), '"pedido"* "12"* "34"*', 'texto comum não é colado');
  assert.equal(ftsQuery('João "da" Silva'), '"João"* "da"* "Silva"*');
  assert.equal(ftsQuery('---'), null);
});

test('conexões: segredos criptografados no banco, list sem valores, merge no update, bloqueia apagar em uso', () => {
  const { db, conns, settings } = mk();
  conns.create({ id: 'feegow-x', system: 'feegow', name: 'Feegow Clínica X', secrets: { token: 'TOKEN-SECRETO-123' }, config: { baseUrl: 'https://f.test' } });
  const raw = db.get<{ secrets_enc: Uint8Array }>('SELECT secrets_enc FROM connections WHERE id = ?', 'feegow-x')!;
  assert.ok(!Buffer.from(raw.secrets_enc).toString('utf8').includes('TOKEN-SECRETO'), 'não pode estar em texto claro');
  assert.deepEqual(conns.list().map((c) => ({ id: c.id, keys: c.secretKeys })), [{ id: 'feegow-x', keys: ['token'] }]);
  assert.ok(!JSON.stringify(conns.list()).includes('TOKEN-SECRETO'));
  assert.equal(conns.get('feegow-x')!.secrets.token, 'TOKEN-SECRETO-123');
  conns.update('feegow-x', { secrets: { extra: 'outro-segredo' } });
  assert.deepEqual(Object.keys(conns.get('feegow-x')!.secrets).sort(), ['extra', 'token']);
  settings.update('a', { connections: { prontuario: 'feegow-x' } });
  assert.throws(() => conns.delete('feegow-x'), /em uso/);
  settings.update('a', { connections: {} });
  conns.delete('feegow-x');
  assert.equal(conns.list().length, 0);
  assert.throws(() => new ConnectionsStore(db, null).create({ id: 'ab', system: 's', name: 'n', secrets: {} }), /APP_SECRET_KEY/);
  assert.throws(() => conns.create({ id: 'Id Inválido!', system: 's', name: 'n', secrets: {} }), /inválido/);
});

test('configuração da automação: criada sob demanda (ligada), token único, update zera next_run_at', () => {
  const { settings } = mk();
  assert.equal(settings.get('x'), undefined);
  const a = settings.ensure('x');
  const b = settings.ensure('y');
  assert.equal(settings.ensure('x').webhookToken, a.webhookToken, 'ensure é idempotente');
  assert.notEqual(a.webhookToken, b.webhookToken);
  assert.equal(a.webhookToken.length, 48);
  assert.equal(b.enabled, true);
  assert.deepEqual([b.config, b.connections, b.scheduleCron], [{}, {}, null]);
  settings.update('x', { scheduleCron: '0 6 * * *' });
  settings.setNextRun('x', 123);
  assert.equal(settings.get('x')!.nextRunAt, 123);
  settings.update('x', { scheduleCron: '0 7 * * *' });
  assert.equal(settings.get('x')!.nextRunAt, null);
  assert.deepEqual(settings.schedulable().map((i) => i.automationId), ['x']);
  settings.setEnabled('x', false);
  assert.deepEqual(settings.schedulable(), [], 'desligada não agenda');
  const t = a.webhookToken;
  assert.notEqual(settings.rotateToken('x').webhookToken, t);
});

test('execuções: eventos, itens e busca de texto por nome, telefone e acento', () => {
  const { runs } = mk();
  runs.create({ id: 'r1', automationId: 'sync', trigger: 'webhook', input: { a: 1 } });
  runs.setRunning('r1');
  runs.addEvent({ runId: 'r1', level: 'error', kind: 'http', message: 'POST crm → 400', data: { status: 400, corpo: 'telefone inválido', nome: 'João da Conceição' } });
  runs.addEvent({ runId: 'r1', level: 'info', kind: 'log', message: 'Lote recebido' });
  runs.addItem({ runId: 'r1', key: '123', status: 'failed', label: 'João da Conceição', detail: '38999566564', error: 'HTTP 400' });
  runs.addItem({ runId: 'r1', key: '124', status: 'ok', label: 'Maria Souza' });
  runs.finish('r1', { status: 'partial', summary: { n: 2 }, itemsOk: 1, itemsFailed: 1, itemsSkipped: 0 });

  assert.equal(runs.get('r1')!.status, 'partial');
  assert.equal(runs.searchEvents('conceicao')[0]!.runId, 'r1'); // sem acento acha com acento
  assert.equal(runs.searchEvents('telefone inválido').length, 1);
  assert.equal(runs.searchEvents('lote', { level: 'error' }).length, 0);
  assert.equal(runs.searchEvents('crm', { automationId: 'outra' }).length, 0);
  assert.equal(runs.searchItems('38999566564')[0]!.key, '123');
  assert.equal(runs.searchItems('(38) 99956')[0]!.key, '123'); // prefixo
  assert.equal(runs.searchItems('joao')[0]!.label, 'João da Conceição');
  assert.deepEqual(runs.items('r1', { status: 'failed' }).map((i) => i.key), ['123']);
  assert.equal(runs.events('r1', { afterId: 1 }).length, 1);
});

test('evento com dados enormes é truncado', () => {
  const { runs } = mk();
  runs.create({ id: 'r', automationId: 'a', trigger: 'manual' });
  runs.addEvent({ runId: 'r', level: 'info', kind: 'log', message: 'grande', data: { x: 'a'.repeat(50_000) } });
  const d = runs.events('r')[0]!.data as { truncado?: boolean };
  assert.equal(d.truncado, true);
});

test('lista de execuções: filtros e esconder ignoradas', () => {
  const { runs } = mk();
  const mkRun = (id: string, status: 'ok' | 'ignored' | 'failed', automationId: string, t: number) => {
    runs.create({ id, automationId, trigger: 'inbox', now: t });
    runs.finish(id, { status, itemsOk: 0, itemsFailed: 0, itemsSkipped: 0, now: t });
  };
  mkRun('a', 'ok', 'x', 1000);
  mkRun('b', 'ignored', 'x', 2000);
  mkRun('c', 'failed', 'y', 3000);
  assert.deepEqual(runs.list().map((r) => r.id), ['c', 'b', 'a']);
  assert.deepEqual(runs.list({ hideIgnored: true }).map((r) => r.id), ['c', 'a']);
  assert.deepEqual(runs.list({ automationId: 'x' }).map((r) => r.id), ['b', 'a']);
  assert.deepEqual(runs.list({ status: ['failed', 'ok'], since: 1500 }).map((r) => r.id), ['c']);
});

test('boot: execuções em andamento viram "interrompido" e a fila volta a "pendente"', () => {
  const { runs, inbox } = mk();
  runs.create({ id: 'r1', automationId: 'a', trigger: 'manual' });
  runs.setRunning('r1');
  runs.create({ id: 'r2', automationId: 'a', trigger: 'manual' });
  runs.create({ id: 'r3', automationId: 'a', trigger: 'manual' });
  runs.finish('r3', { status: 'ok', itemsOk: 0, itemsFailed: 0, itemsSkipped: 0 });
  assert.equal(runs.markInterrupted(), 2);
  assert.equal(runs.get('r1')!.status, 'interrupted');
  assert.equal(runs.get('r3')!.status, 'ok');
  assert.match(runs.events('r1')[0]!.message, /reiniciado/);

  inbox.enqueue({ automationId: 'i', idempotencyKey: 'k1', payload: { a: 1 } });
  inbox.claim(10);
  assert.equal(inbox.recoverProcessing(), 1);
  assert.equal(inbox.list({ status: 'pending' }).length, 1);
});

test('inbox: idempotência, claim atômico, retry com atraso e ignorados', () => {
  const { inbox } = mk();
  const a = inbox.enqueue({ automationId: 'i', idempotencyKey: 'msg-1', payload: { t: 'oi' }, now: 1000 });
  const dup = inbox.enqueue({ automationId: 'i', idempotencyKey: 'msg-1', payload: { t: 'oi de novo' }, now: 1001 });
  assert.equal(a.duplicate, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.id, a.id);
  assert.equal(inbox.enqueue({ automationId: 'outra', idempotencyKey: 'msg-1', payload: {} }).duplicate, false, 'chave é por automação');
  assert.equal(inbox.enqueue({ automationId: 'i', payload: 1 }).duplicate, false);
  assert.equal(inbox.enqueue({ automationId: 'i', payload: 1 }).duplicate, false, 'sem chave nunca deduplica');

  const claimed = inbox.claim(1, 2000);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0]!.attempts, 1);
  assert.equal(claimed[0]!.status, 'processing');
  inbox.retryAt(a.id, 5000, 'erro 500');
  assert.equal(inbox.claim(10, 4000).some((r) => r.id === a.id), false, 'ainda em espera');
  assert.equal(inbox.claim(10, 6000).find((r) => r.id === a.id)!.attempts, 2);
  inbox.finish(a.id, { status: 'done', runId: 'run-9' });
  assert.equal(inbox.get(a.id)!.runId, 'run-9');

  const ign = inbox.enqueue({ automationId: 'i', payload: {}, status: 'ignored', reason: 'automação desligada' });
  assert.equal(inbox.get(ign.id)!.status, 'ignored');
});

test('estado persistente: get/set/delete/keys e isolamento por dono', () => {
  const { state } = mk();
  state.set('inst-a', 'avisados:1', { em: 1 });
  state.set('inst-a', 'avisados:2', true);
  state.set('inst-b', 'avisados:1', 'outro');
  assert.deepEqual(state.get('inst-a', 'avisados:1'), { em: 1 });
  assert.equal(state.get('inst-b', 'avisados:1'), 'outro');
  assert.deepEqual(state.keys('inst-a', 'avisados:'), ['avisados:1', 'avisados:2']);
  state.set('inst-a', 'avisados:1', 'novo');
  assert.equal(state.get('inst-a', 'avisados:1'), 'novo');
  state.delete('inst-a', 'avisados:1');
  assert.equal(state.get('inst-a', 'avisados:1'), undefined);
});

test('retenção: apaga runs/eventos/itens/entrada antigos (e o índice de busca), mantém recentes e o ESTADO', () => {
  const { db, runs, inbox, state } = mk();
  const now = 100 * DAY;
  const old = now - 31 * DAY;
  const recent = now - 2 * DAY;
  for (const [id, t] of [['velho', old], ['novo', recent]] as const) {
    runs.create({ id, automationId: 'a', trigger: 'manual', now: t });
    runs.finish(id, { status: 'ok', itemsOk: 1, itemsFailed: 0, itemsSkipped: 0, now: t });
    runs.addEvent({ runId: id, level: 'info', kind: 'log', message: `evento ${id} Conceição`, ts: t });
    runs.addItem({ runId: id, key: id, status: 'ok', label: `Paciente ${id}`, ts: t });
    inbox.enqueue({ automationId: 'i', idempotencyKey: id, payload: {}, status: 'done', now: t });
  }
  runs.create({ id: 'rodando-velho', automationId: 'a', trigger: 'manual', now: old });
  runs.setRunning('rodando-velho', old);
  state.set('i', 'k', 'permanece', old);

  const res = purgeOlderThan(db, runs, inbox, 30, now);
  assert.deepEqual({ runs: res.runs, events: res.events, items: res.items, inbox: res.inbox }, { runs: 1, events: 1, items: 1, inbox: 1 });
  assert.equal(runs.get('velho'), undefined);
  assert.ok(runs.get('novo'));
  assert.ok(runs.get('rodando-velho'), 'execução em andamento nunca é apagada');
  assert.deepEqual(runs.searchEvents('conceicao').map((e) => e.runId), ['novo'], 'índice de busca também foi limpo');
  assert.deepEqual(runs.searchItems('paciente').map((i) => i.key), ['novo']);
  assert.equal(state.get('i', 'k'), 'permanece');
});

test('banco em arquivo: reabre com os dados e não reaplica migrações', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'plat-'));
  try {
    const a = new DB(join(dir, 'sub', 'app.db'));
    new RunsStore(a).create({ id: 'persistido', automationId: 'x', trigger: 'manual' });
    a.close();
    const b = new DB(join(dir, 'sub', 'app.db'));
    assert.ok(new RunsStore(b).get('persistido'));
    assert.equal(Number((b.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), MIGRATIONS.length);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
