import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { silentLogger } from '../src/logger.js';
import { createPlatform, type Platform } from '../src/platform/platform.js';
import { createApp } from '../src/server.js';
import type { HttpRequest } from '../src/types.js';
import { FakeHttp, FakePainel, feegowPatients, ok } from './helpers.js';

const AUTOMATIONS = fileURLToPath(new URL('../src/automations', import.meta.url));
const H = { 'x-webhook-secret': 's3cret', 'content-type': 'application/json' };

const abertos: Array<() => Promise<void>> = [];
// Mesmo que um teste falhe no meio, servidor e banco são fechados (senão o processo de teste não termina)
after(async () => {
  for (const close of abertos) await close().catch(() => undefined);
});

/** Plataforma real (descobre as automações das pastas) com a rede simulada. */
const AUTO = 'aaaaaaaa-0000-4000-8000-000000000001'; // id da automação no painel
/** Contas como o painel guarda (prontuário + tokens que viriam do Vault). */
const painelPadrao = () =>
  new FakePainel()
    .conta('c1', { prontuario: 'feegow', apiToken: 'TOKEN-FG-DO-VAULT', crmToken: 'crm-token-do-vault', activeAutomations: [AUTO] })
    .conta('c2', { prontuario: 'feegow', apiToken: 'TOKEN-FG-2', crmToken: 'crm-token-2', activeAutomations: [AUTO] })
    .conta('amp', { prontuario: 'amplimed', apiToken: 'Basic AMP', crmToken: 'crm-amp', amplimedIdentifier: 'integracao-clinica-x', activeAutomations: [AUTO] })
    .conta('desativada', { prontuario: 'feegow', apiToken: 'x-token-1', crmToken: 'x-token-2', activeAutomations: [] })
    .conta('medx', { prontuario: 'medx', apiToken: 'x-token-1', crmToken: 'x-token-2', activeAutomations: [AUTO] })
    .conta('sem-crm', { prontuario: 'feegow', apiToken: 'x-token-1', crmToken: null, activeAutomations: [AUTO] });

async function boot(handler: (req: HttpRequest, n: number) => any, painel: FakePainel = painelPadrao()) {
  const http = new FakeHttp(handler);
  const platform = await createPlatform({ dbPath: ':memory:', automationsDir: AUTOMATIONS, painel, log: silentLogger, makeHttp: () => http });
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
  const job = async (r: Response) => finished(((await r.json()) as { jobId: string }).jobId);
  return { http, platform, painel, base, post, finished, job, close };
}
const isCrm = (r: HttpRequest) => r.url.includes('/core/v1/contact');
const fgOk = (patients = feegowPatients(3)) => (r: HttpRequest) => (isCrm(r) ? ok({}) : ok({ content: patients }));

test('plataforma descobre as automações das pastas', async () => {
  const t = await boot(fgOk());
  assert.deepEqual(t.platform.registry.list().map((a) => a.id), ['sincronizar-pacientes']);
  await t.close();
});

test('painel chama com conta_id + automation_id: prontuário e tokens vêm do Supabase do painel, nunca do corpo', async () => {
  const t = await boot(fgOk());
  const body = { conta_id: 'c1', automation_id: AUTO, origem: 'manual', api_token: 'TOKEN-VELHO-DO-CORPO' };

  assert.equal((await fetch(t.base + '/webhook/sincronizar-pacientes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status, 401);
  for (const b of [{ automation_id: AUTO }, { ...body, sample: 0 }, { ...body, sample: 101 }, { ...body, sample: 'cinco' }, { ...body, sample: 2.5 }]) {
    assert.equal((await t.post('/webhook/sincronizar-pacientes', b)).status, 400, JSON.stringify(b).slice(0, 60));
  }
  assert.equal((await t.post('/webhook/importacao-amplimed', { ...body, prontuario_type: 'feegow' })).status, 400, 'prontuario_type diferente do endereço antigo');

  const r = await t.post('/webhook/sincronizar-pacientes', body);
  assert.equal(r.status, 202);
  const { jobId } = (await r.clone().json()) as { jobId: string };
  const final = await t.finished(jobId);
  assert.equal(final.status, 'ok');
  assert.equal(final.trigger, 'manual');
  assert.equal(final.scope, 'c1');
  assert.deepEqual(t.painel.calls[0], { contaId: 'c1', automationId: AUTO });

  const job = (await (await fetch(`${t.base}/jobs/${jobId}`, { headers: H })).json()) as { status: string; contaId: string; automationId: string; report: { synced: number; prontuario: string } };
  assert.equal(job.status, 'ok');
  assert.equal(job.contaId, 'c1');
  assert.equal(job.automationId, AUTO);
  assert.equal(job.report.synced, 3);
  assert.equal(job.report.prontuario, 'feegow');
  assert.equal(t.http.calls[0]!.headers?.['X-Access-Token'], 'TOKEN-FG-DO-VAULT');
  assert.ok(t.http.calls.filter(isCrm).every((c) => c.headers?.authorization === 'crm-token-do-vault'));
  const all = JSON.stringify([final, t.platform.runs.events(jobId), t.platform.runs.items(jobId)]);
  assert.ok(!all.includes('TOKEN-FG-DO-VAULT') && !all.includes('crm-token-do-vault') && !all.includes('TOKEN-VELHO-DO-CORPO'), 'nenhum token nos logs');
  await t.close();
});

test('endereços antigos do n8n continuam valendo, mas o prontuário da conta precisa ser o do endereço', async () => {
  const t = await boot(fgOk());
  const ok1 = await t.job(await t.post('/webhook/importacao-fgw', { conta_id: 'c1', automation_id: AUTO, prontuario_type: 'feegow' }));
  assert.equal(ok1.status, 'ok');
  const errado = await t.job(await t.post('/webhook/importacao-all4clinic', { conta_id: 'c1', automation_id: AUTO }));
  assert.equal(errado.status, 'failed');
  assert.match(errado.error!, /endereço chamado é do prontuário all4clinic, mas a conta usa feegow/);
  await t.close();
});

test('conflito 409 por conta (qualquer endereço), e outra conta passa', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const t = await boot(async (r: HttpRequest) => (isCrm(r) ? ok({}) : (await gate, ok({ content: feegowPatients(2) }))));
  const a = await t.post('/webhook/sincronizar-pacientes', { conta_id: 'c1', automation_id: AUTO });
  assert.equal(a.status, 202);
  const { jobId } = (await a.json()) as { jobId: string };
  const dup = await t.post('/webhook/importacao-fgw', { conta_id: 'c1', automation_id: AUTO });
  assert.equal(dup.status, 409);
  assert.equal(((await dup.json()) as { jobId: string }).jobId, jobId);
  assert.equal((await t.post('/webhook/sincronizar-pacientes', { conta_id: 'c2', automation_id: AUTO })).status, 202);
  release();
  await t.finished(jobId);
  await t.close();
});

test('o que a conta configurou no painel decide: desativada é ignorada; sem token, sem conta ou prontuário sem suporte falham claro', async () => {
  const t = await boot(fgOk());
  const run = (conta_id: string) => t.post('/webhook/sincronizar-pacientes', { conta_id, automation_id: AUTO, origem: 'agendamento' }).then(t.job);

  const des = await run('desativada');
  assert.equal(des.status, 'ignored');
  assert.equal(des.trigger, 'schedule');
  assert.match(JSON.stringify(des.summary), /desativada para esta conta/);
  assert.match((await run('medx')).error!, /prontuário "medx" não é suportado/);
  assert.match((await run('sem-crm')).error!, /token da API do CRM/);
  assert.match((await run('nao-existe')).error!, /não tem configuração salva no painel/);
  assert.equal(t.http.calls.length, 0, 'nada foi chamado fora');
  await t.close();
});

test('Amplimed usa o identifier da conta (amplimed_identifier do painel)', async () => {
  const t = await boot((r: HttpRequest) => (isCrm(r) ? ok({}) : ok([])));
  await t.job(await t.post('/webhook/sincronizar-pacientes', { conta_id: 'amp', automation_id: AUTO, dry_run: true }));
  assert.equal(t.http.calls[0]!.headers?.identifier, 'integracao-clinica-x');
  assert.equal(t.http.calls[0]!.headers?.['x-authorization'], 'Basic AMP');
  await t.close();
});

test('execução registra TUDO: itens (ok/falha/descartado), progresso, linha do tempo e busca por nome/telefone', async () => {
  const patients = [
    ...feegowPatients(2), // 1 e 2: válidos
    { patient_id: 50, nome: 'Sem Telefone Silva', celular: '' },
    { patient_id: 2, nome: 'Duplicado', celular: '11911111111' },
  ];
  const t = await boot((r: HttpRequest) => {
    if (!isCrm(r)) return ok({ content: patients });
    if ((r.body as { metadata: { patient_id: string } }).metadata.patient_id === '2') throw Object.assign(new Error('HTTP 400'), { status: 400 });
    return ok({});
  });
  const run = await t.job(await t.post('/webhook/sincronizar-pacientes', { conta_id: 'c1', automation_id: AUTO }));

  assert.equal(run.status, 'partial'); // 1 falha no CRM
  assert.deepEqual([run.itemsOk, run.itemsFailed, run.itemsSkipped], [1, 1, 1]);
  assert.deepEqual(run.progress, { done: 2, total: 2, note: 'contatos enviados' });
  const items = t.platform.runs.items(run.id);
  assert.deepEqual(items.map((i) => `${i.key}:${i.status}`).sort(), ['1:ok', '2:failed', '50:skipped']);
  assert.equal(items.find((i) => i.key === '50')!.error, 'Descartado: paciente sem telefone');
  assert.equal(items.find((i) => i.key === '1')!.detail, '11900000000');
  assert.ok(items.find((i) => i.key === '2')!.error);

  const steps = t.platform.runs.events(run.id, { kind: 'step' }).map((e) => e.message);
  assert.ok(steps.some((m) => m.startsWith('✔ Buscar a configuração da conta no painel')));
  assert.ok(steps.some((m) => m.startsWith('✔ Buscar pacientes no prontuário')) && steps.some((m) => m.startsWith('✔ Enviar contatos ao CRM')));
  // "por que o paciente X não sincronizou?" -> busca por nome e por telefone
  assert.equal(t.platform.runs.searchItems('Sem Telefone')[0]!.key, '50');
  assert.ok(t.platform.runs.searchItems('(11) 90000').length > 0, 'telefone digitado com máscara acha o número guardado só com dígitos');
  assert.equal((run.summary as { duplicates: number }).duplicates, 1);
  await t.close();
});

test('dry_run: não exige token do CRM e não chama o CRM; amostra devolve prévia sem máscara', async () => {
  const t = await boot(fgOk(feegowPatients(10)));
  const run = await t.job(await t.post('/webhook/sincronizar-pacientes', { conta_id: 'sem-crm', automation_id: AUTO, sample: 2, dry_run: true }));
  assert.equal(run.status, 'ok');
  assert.equal(t.http.calls.filter(isCrm).length, 0);
  const summary = run.summary as { sample: number; preview: { contacts: Array<{ name: string; phoneNumber: string }> } };
  assert.equal(summary.sample, 2);
  assert.equal(summary.preview.contacts[0]!.name, 'Paciente 1');
  assert.equal(summary.preview.contacts[0]!.phoneNumber, '11900000000');
  await t.close();
});
