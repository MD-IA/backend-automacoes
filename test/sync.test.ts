import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feegowAdapter } from '../src/adapters/feegow.js';
import { amplimedAdapter } from '../src/adapters/amplimed.js';
import { InfiniteCrmClient } from '../src/crm.js';
import { HttpError } from '../src/http.js';
import { silentLogger } from '../src/logger.js';
import { runSync } from '../src/sync.js';
import { FakeHttp, feegowPatients, ok } from './helpers.js';

function setup(opts: { prontuario: FakeHttp; crmHandler?: ConstructorParameters<typeof FakeHttp>[0] }) {
  const crmHttp = new FakeHttp(opts.crmHandler ?? (() => ok({})));
  const crm = new InfiniteCrmClient({ baseUrl: 'https://crm.test', token: 'CRMTOKEN', http: crmHttp });
  const sleeps: number[] = [];
  const base = { http: opts.prontuario, crm, log: silentLogger, delayMs: 2000, token: 'T', sleep: async (ms: number) => void sleeps.push(ms) };
  return { crmHttp, sleeps, base };
}

test('fluxo completo Feegow: descarta inválidos, deduplica, envia com payload e pausa corretos', async () => {
  const patients = [
    ...feegowPatients(3),
    { patient_id: 2, nome: 'Duplicado', celular: '11911111111' }, // id repetido
    { patient_id: 50, nome: 'Sem Fone', celular: '' },
    { patient_id: 51, nome: '', celular: '11922222222' },
  ];
  const { crmHttp, sleeps, base } = setup({ prontuario: new FakeHttp(() => ok({ content: patients })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test') });

  assert.equal(report.fetched, 6);
  assert.equal(report.duplicates, 1);
  assert.deepEqual(report.skipped, { sem_telefone: 1, sem_nome: 1 });
  assert.equal(report.synced, 3);
  assert.equal(report.status, 'ok');
  assert.equal(crmHttp.calls.length, 3);
  assert.deepEqual(sleeps, [2000, 2000]); // pausa entre contatos, não depois do último

  const first = crmHttp.calls[0]!;
  assert.equal(first.url, 'https://crm.test/core/v1/contact');
  assert.equal(first.headers?.authorization, 'CRMTOKEN');
  assert.deepEqual(first.body, {
    name: 'Paciente 1',
    phoneNumber: '11900000000',
    tagNames: ['Paciente'],
    metadata: { sexo: 'Masculino', data_nascimento: '10/05/1990', aniversario: '10/05', patient_id: '1' },
    options: { upsert: true, upsertFields: ['PhoneNumber', 'Name', 'Tags', 'Metadata'], upsertTagOperation: 'INSERTIFNOTEXISTS', getIfExists: false },
  });
});

test('nomes com aspas não quebram o payload (o template JSON do n8n quebrava)', async () => {
  const { crmHttp, base } = setup({ prontuario: new FakeHttp(() => ok({ content: [{ patient_id: 1, nome: 'Ana "Nina" D\'Ávila', celular: '11999999999' }] })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test') });
  assert.equal(report.synced, 1);
  assert.equal((crmHttp.calls[0]!.body as any).name, 'Ana "Nina" D\'Ávila');
});

test('dry-run busca e valida mas NÃO chama o CRM', async () => {
  const { crmHttp, base } = setup({ prontuario: new FakeHttp(() => ok({ content: feegowPatients(5) })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), dryRun: true });
  assert.equal(report.toSync, 5);
  assert.equal(report.synced, 0);
  assert.equal(crmHttp.calls.length, 0);
});

test('maxContacts limita o envio', async () => {
  const { crmHttp, base } = setup({ prontuario: new FakeHttp(() => ok({ content: feegowPatients(5) })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), maxContacts: 2 });
  assert.equal(report.synced, 2);
  assert.equal(crmHttp.calls.length, 2);
});

test('falha do CRM em um contato não interrompe os demais; status vira partial', async () => {
  const { base } = setup({
    prontuario: new FakeHttp(() => ok({ content: feegowPatients(3) })),
    crmHandler: (_r, n) => {
      if (n === 2) throw new HttpError(400, 'telefone inválido', 'https://crm.test/core/v1/contact');
      return ok({});
    },
  });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test') });
  assert.equal(report.synced, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.status, 'partial');
  assert.match(report.errorSamples[0]!, /^2: HTTP 400/); // id do paciente, sem nome/telefone
});

test('Amplimed: janela com erro => partial, mas as outras são sincronizadas', async () => {
  const prontuario = new FakeHttp((_r, n) => {
    if (n === 1) throw new Error('timeout');
    if (n === 2) return ok([{ nomeSocial: 'SOUZA, ANA', cpf: '1', celular: '11999999999' }]);
    if (n === 3) return ok([{ nomeSocial: 'SOUZA, ANA', cpf: '1', celular: '11999999999' }]); // mesma pessoa na janela vizinha
    return ok([]);
  });
  const { crmHttp, base } = setup({ prontuario });
  const report = await runSync({ ...base, adapter: amplimedAdapter('https://amp.test') });
  assert.equal(report.fetchFailures.length, 1);
  assert.equal(report.duplicates, 1);
  assert.equal(report.synced, 1);
  assert.equal(report.status, 'partial');
  assert.equal((crmHttp.calls[0]!.body as any).options.getIfExists, true);
  assert.deepEqual((crmHttp.calls[0]!.body as any).options.upsertFields, ['Name', 'PhoneNumber', 'Metadata']);
});

test('Amplimed: todas as janelas falhando (ex.: token inválido) é erro, não "sucesso com zero"', async () => {
  const { base } = setup({ prontuario: new FakeHttp(() => { throw new HttpError(401, 'unauthorized', 'https://amp.test'); }) });
  await assert.rejects(runSync({ ...base, adapter: amplimedAdapter('https://amp.test') }), /nenhuma busca teve sucesso/);
});

test('Feegow: falha de busca aborta tudo e não envia nada ao CRM', async () => {
  const { crmHttp, base } = setup({ prontuario: new FakeHttp(() => { throw new HttpError(401, 'x', 'https://fg.test'); }) });
  await assert.rejects(runSync({ ...base, adapter: feegowAdapter('https://fg.test') }), /HTTP 401/);
  assert.equal(crmHttp.calls.length, 0);
});

test('abort (shutdown) interrompe o envio e marca aborted', async () => {
  const ac = new AbortController();
  const { base } = setup({ prontuario: new FakeHttp(() => ok({ content: feegowPatients(5) })), crmHandler: (_r, n) => { if (n === 2) ac.abort(); return ok({}); } });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), signal: ac.signal });
  assert.equal(report.aborted, true);
  assert.equal(report.status, 'aborted');
  assert.ok(report.synced < 5);
});
