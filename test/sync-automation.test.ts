import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { silentLogger } from '../src/logger.js';
import { createPlatform, type Platform } from '../src/platform/platform.js';
import { createApp } from '../src/server.js';
import { config as appConfig } from '../src/config.js';
import type { HttpRequest } from '../src/types.js';
import { FakeHttp, feegowPatients, ok } from './helpers.js';

const AUTOMATIONS = fileURLToPath(new URL('../src/automations', import.meta.url));
const H = { 'x-webhook-secret': 's3cret', 'content-type': 'application/json' };

const abertos: Array<() => Promise<void>> = [];
// Mesmo que um teste falhe no meio, servidor e banco são fechados (senão o processo de teste não termina)
after(async () => {
  for (const close of abertos) await close().catch(() => undefined);
});

/** Plataforma real (descobre as automações das pastas) com a rede simulada. */
async function boot(handler: (req: HttpRequest, n: number) => ReturnType<FakeHttp['request']> | Promise<ReturnType<FakeHttp['request']>> extends never ? never : any) {
  const http = new FakeHttp(handler);
  const platform = await createPlatform({ dbPath: ':memory:', secretKey: 'chave-mestra-de-teste-bem-comprida-1', automationsDir: AUTOMATIONS, log: silentLogger, makeHttp: () => http });
  const server = createApp({ platform, webhookSecret: 's3cret' });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: H, body: JSON.stringify(body) });
  const finished = async (id: string) => {
    for (let i = 0; i < 400; i++) {
      const r = platform.runs.get(id)!;
      if (!['queued', 'running'].includes(r.status)) return r;
      await new Promise((x) => setTimeout(x, 5));
    }
    throw new Error('execução não terminou');
  };
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.close();
    await platform.stop();
  };
  abertos.push(close);
  return { http, platform, base, post, finished, close };
}
const isCrm = (r: HttpRequest) => r.url.includes('/core/v1/contact');
const fgOk = (patients = feegowPatients(3)) => (r: HttpRequest) => (isCrm(r) ? ok({}) : ok({ content: patients }));

test('plataforma descobre as automações das pastas', async () => {
  const t = await boot(fgOk());
  assert.deepEqual(t.platform.registry.list().map((a) => a.id).sort(), ['ping-http', 'sincronizar-pacientes']);
  await t.close();
});

test('Painel (legado): mesmas URLs, validações, 202 com jobId e GET /jobs/<id>', async () => {
  const t = await boot(fgOk());
  const valid = { conta_id: 'c1', automation_id: 'a1', api_token: '\tTOKEN-FG ', crm_api_token: 'crm-token-abc', prontuario_type: 'feegow' };

  assert.equal((await fetch(t.base + '/webhook/importacao-fgw', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(valid) })).status, 401);
  for (const [path, body] of [
    ['/sync', { ...valid, api_token: '  ' }],
    ['/sync', { ...valid, crm_api_token: undefined }],
    ['/sync', { ...valid, prontuario_type: 'tasy' }],
    ['/sync', { ...valid, prontuario_type: undefined }],
    ['/webhook/importacao-amplimed', valid], // tipo diferente do caminho
    ['/sync', { ...valid, sample: 0 }],
    ['/sync', { ...valid, sample: 101 }],
    ['/sync', { ...valid, sample: 'cinco' }],
    ['/sync', { ...valid, sample: 2.5 }],
  ] as const) assert.equal((await t.post(path, body)).status, 400, `${path} ${JSON.stringify(body).slice(0, 60)}`);
  assert.equal((await t.post('/webhook/nao-existe', valid)).status, 404);

  const r = await t.post('/webhook/importacao-fgw', valid);
  assert.equal(r.status, 202);
  const j = (await r.json()) as { jobId: string; status: string; prontuario: string };
  assert.equal(j.prontuario, 'feegow');
  const final = await t.finished(j.jobId);
  assert.equal(final.status, 'ok');

  const job = (await (await fetch(`${t.base}/jobs/${j.jobId}`, { headers: H })).json()) as { status: string; prontuario: string; contaId: string; automationId: string; report: { synced: number; fetched: number } };
  assert.equal(job.status, 'ok');
  assert.equal(job.prontuario, 'feegow');
  assert.equal(job.contaId, 'c1');
  assert.equal(job.automationId, 'a1');
  assert.equal(job.report.synced, 3);
  assert.equal(t.http.calls[0]!.headers?.['X-Access-Token'], 'TOKEN-FG', 'tab/espaço removidos');
  assert.ok(t.http.calls.filter(isCrm).every((c) => c.headers?.authorization === 'crm-token-abc'));
  await t.close();
});

test('Painel: conflito 409 por clínica+prontuário, e outra clínica passa', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = await boot(async (r: HttpRequest) => (isCrm(r) ? ok({}) : (await gate, ok({ content: feegowPatients(2) }))));
  const body = { api_token: 'tok-aaaa', crm_api_token: 'crm-aaaa', prontuario_type: 'feegow' };
  const a = await t.post('/sync', { ...body, conta_id: 'clinica-1' });
  assert.equal(a.status, 202);
  const { jobId } = (await a.json()) as { jobId: string };
  const dup = await t.post('/sync', { ...body, conta_id: 'clinica-1' });
  assert.equal(dup.status, 409);
  assert.equal(((await dup.json()) as { jobId: string }).jobId, jobId);
  assert.equal((await t.post('/sync', { ...body, conta_id: 'clinica-2' })).status, 202);
  assert.equal((await t.post('/sync', { ...body, conta_id: 'clinica-1', prontuario_type: 'amplimed' })).status, 202, 'outro prontuário da mesma conta');
  release();
  await t.finished(jobId);
  await t.close();
});

test('execução registra TUDO: itens (ok/falha/descartado), progresso, linha do tempo e busca por nome/telefone', async () => {
  const patients = [
    ...feegowPatients(2), // 1 e 2: válidos
    { patient_id: 50, nome: 'Sem Telefone Silva', celular: '' },
    { patient_id: 2, nome: 'Duplicado', celular: '11911111111' },
  ];
  const t = await boot((r: HttpRequest, n: number) => {
    if (!isCrm(r)) return ok({ content: patients });
    if ((r.body as { metadata: { patient_id: string } }).metadata.patient_id === '2') throw Object.assign(new Error('HTTP 400'), { status: 400 });
    return ok({});
  });
  const r = await t.post('/sync', { api_token: 'tok-bbbb', crm_api_token: 'crm-bbbb', prontuario_type: 'feegow', conta_id: 'c9' });
  const run = await t.finished(((await r.json()) as { jobId: string }).jobId);

  assert.equal(run.status, 'partial'); // 1 falha no CRM
  assert.deepEqual([run.itemsOk, run.itemsFailed, run.itemsSkipped], [1, 1, 1]);
  assert.deepEqual(run.progress, { done: 2, total: 2, note: 'contatos enviados' });
  const items = t.platform.runs.items(run.id);
  assert.deepEqual(items.map((i) => `${i.key}:${i.status}`).sort(), ['1:ok', '2:failed', '50:skipped']);
  assert.equal(items.find((i) => i.key === '50')!.error, 'Descartado: paciente sem telefone');
  assert.equal(items.find((i) => i.key === '1')!.detail, '11900000000');
  assert.ok(items.find((i) => i.key === '2')!.error);

  const steps = t.platform.runs.events(run.id, { kind: 'step' }).map((e) => e.message);
  assert.ok(steps.some((m) => m.startsWith('✔ Buscar pacientes no prontuário')) && steps.some((m) => m.startsWith('✔ Enviar contatos ao CRM')));
  // "por que o paciente X não sincronizou?" -> busca por nome e por telefone
  assert.equal(t.platform.runs.searchItems('Sem Telefone')[0]!.key, '50');
  assert.ok(t.platform.runs.searchItems('(11) 90000').length > 0, 'telefone digitado com máscara acha o número guardado só com dígitos');
  assert.deepEqual(t.platform.runs.searchItems('11900000000').map((i) => i.key).sort(), ['1', '2'], 'os dois pacientes sintéticos têm o mesmo telefone');
  assert.ok(!JSON.stringify([run, t.platform.runs.events(run.id)]).includes('crm-bbbb'));
  assert.equal((run.summary as { duplicates: number }).duplicates, 1);
  await t.close();
});

test('dry_run pelo Painel: não exige token do CRM e não chama o CRM; prévia sempre MASCARADA (o registro fica guardado)', async () => {
  const t = await boot(fgOk(feegowPatients(10)));
  const r = await t.post('/sync', { api_token: 'tok-cccc', prontuario_type: 'feegow', sample: 2, dry_run: true });
  assert.equal(r.status, 202);
  const run = await t.finished(((await r.json()) as { jobId: string }).jobId);
  assert.equal(run.status, 'ok');
  assert.equal(t.http.calls.filter(isCrm).length, 0);
  const summary = run.summary as { sample: number; preview: { contacts: Array<{ name: string; phoneNumber: string }> } };
  assert.equal(summary.sample, 2);
  assert.equal(summary.preview.contacts.length, 2);
  assert.notEqual(summary.preview.contacts[0]!.phoneNumber, '11900000000', 'telefone não aparece inteiro');
  assert.ok(!JSON.stringify(run.summary).includes('11900000000'));
  await t.close();
});

test('via instância: tokens vêm das Conexões criptografadas, sem passar pelo gatilho; segredos nunca vazam', async () => {
  const t = await boot(fgOk(feegowPatients(2)));
  const { connections, instances, engine, runs } = t.platform;
  appConfig.crmAllowedHosts.push('crm.exemplo.test');
  connections.create({ id: 'feegow-dorta', system: 'feegow', name: 'Feegow Dorta', secrets: { token: 'FEEGOW-TOKEN-DA-CONEXAO' } });
  connections.create({ id: 'crm-dorta', system: 'infinitecrm', name: 'CRM Dorta', secrets: { token: 'CRM-TOKEN-DA-CONEXAO' }, config: { baseUrl: 'https://crm.exemplo.test' } });
  instances.create({ id: 'sync-dorta', automationId: 'sincronizar-pacientes', name: 'Dorta', scope: 'clinica-dorta', connections: { prontuario: 'feegow-dorta', crm: 'crm-dorta' } });

  const { done } = engine.start({ automationId: 'sincronizar-pacientes', instanceId: 'sync-dorta', trigger: 'schedule' });
  const run = await done;
  assert.equal(run.status, 'ok');
  assert.equal(run.scope, 'clinica-dorta');
  assert.equal(t.http.calls[0]!.headers?.['X-Access-Token'], 'FEEGOW-TOKEN-DA-CONEXAO');
  const crm = t.http.calls.filter(isCrm);
  assert.equal(crm.length, 2);
  assert.equal(crm[0]!.url, 'https://crm.exemplo.test/core/v1/contact', 'baseUrl da conexão');
  assert.equal(crm[0]!.headers?.authorization, 'CRM-TOKEN-DA-CONEXAO');
  const all = JSON.stringify([run, runs.events(run.id), runs.items(run.id)]);
  assert.ok(!all.includes('FEEGOW-TOKEN-DA-CONEXAO') && !all.includes('CRM-TOKEN-DA-CONEXAO'));
  await t.close();
});

test('sem credenciais em lugar nenhum: falha com mensagem que diz o que fazer', async () => {
  const t = await boot(fgOk());
  const { instances, engine } = t.platform;
  instances.create({ id: 'sem-nada', automationId: 'sincronizar-pacientes', name: 'x', config: { prontuario: 'feegow' } });
  const run = await engine.start({ automationId: 'sincronizar-pacientes', instanceId: 'sem-nada', trigger: 'manual' }).done;
  assert.equal(run.status, 'failed');
  assert.match(run.error!, /Sem token do prontuário/);
  await t.close();
});

test('ping-http: automação sem relação com pacientes roda na mesma plataforma (config da instância + agendamento)', async () => {
  const t = await boot((r: HttpRequest) => ok({ url: r.url }));
  const { instances, engine, runs } = t.platform;
  instances.create({ id: 'ping-site', automationId: 'ping-http', name: 'Site', config: { url: 'https://exemplo.test/saude' }, enabled: true, scheduleCron: '* * * * *' });
  const run = await engine.start({ automationId: 'ping-http', instanceId: 'ping-site', trigger: 'manual' }).done;
  assert.equal(run.status, 'ok');
  assert.deepEqual(run.summary, { url: 'https://exemplo.test/saude', status: 200 });
  assert.deepEqual([run.itemsOk, run.itemsFailed], [1, 0]);
  assert.ok(runs.events(run.id).some((e) => e.message.startsWith('✔ Chamar a URL')));
  // config inválida (status fora da faixa) é recusada
  instances.create({ id: 'ping-ruim', automationId: 'ping-http', name: 'ruim', config: { url: 'https://x.test', statusEsperado: 999 } });
  assert.throws(() => engine.start({ automationId: 'ping-http', instanceId: 'ping-ruim', trigger: 'manual' }), /Configuração da instância inválida/);
  await t.close();
});

test('Conexão do CRM apontando para host fora da lista: falha ANTES de mandar o token', async () => {
  const t = await boot(fgOk(feegowPatients(2)));
  const { connections, instances, engine } = t.platform;
  connections.create({ id: 'fg', system: 'feegow', name: 'fg', secrets: { token: 'FG' } });
  connections.create({ id: 'crm-mau', system: 'infinitecrm', name: 'mau', secrets: { token: 'CRM-SECRETO' }, config: { baseUrl: 'https://coletor.atacante.test' } });
  instances.create({ id: 'i-mau', automationId: 'sincronizar-pacientes', name: 'x', connections: { prontuario: 'fg', crm: 'crm-mau' } });
  const run = await engine.start({ automationId: 'sincronizar-pacientes', instanceId: 'i-mau', trigger: 'manual' }).done;
  assert.equal(run.status, 'failed');
  assert.match(run.error!, /não permitido|CRM_ALLOWED_HOSTS/);
  assert.equal(t.http.calls.filter((c) => c.url.includes('atacante')).length, 0);
  await t.close();
});

test('segunda execução só envia o que mudou; full=true reenvia todos; 401 do CRM interrompe na hora', async () => {
  let patients = feegowPatients(5);
  let crmStatus = 200;
  const t = await boot((r: HttpRequest) => {
    if (!isCrm(r)) return ok({ content: patients });
    if (crmStatus !== 200) throw Object.assign(new Error(`HTTP ${crmStatus}`), { status: crmStatus });
    return ok({});
  });
  const body = { api_token: 'tok-delta', crm_api_token: 'crm-delta', prontuario_type: 'feegow', conta_id: 'c-delta' };
  const go = async (extra: Record<string, unknown> = {}) => t.finished(((await (await t.post('/sync', { ...body, ...extra })).json()) as { jobId: string }).jobId);
  const crmCalls = () => t.http.calls.filter(isCrm).length;

  const r1 = await go();
  assert.equal(r1.status, 'ok');
  assert.equal(crmCalls(), 5);

  const r2 = await go();
  assert.equal(r2.status, 'ok');
  assert.equal(crmCalls(), 5, 'nada mudou: nada enviado');
  assert.deepEqual([(r2.summary as { unchanged: number }).unchanged, (r2.summary as { pending: number }).pending], [5, 0]);

  patients = patients.map((p, i) => (i === 0 ? { ...p, nome: 'Nome Novo' } : p));
  await go();
  assert.equal(crmCalls(), 6, 'só o paciente alterado');

  await go({ full: true });
  assert.equal(crmCalls(), 11, 'full reenvia os 5');

  crmStatus = 401;
  const before = crmCalls();
  const r5 = await go({ full: true });
  assert.equal(r5.status, 'failed');
  assert.match(r5.error!, /recusou o token/);
  assert.equal(crmCalls() - before, 1, 'parou no primeiro 401 em vez de tentar os 5');
  await t.close();
});
