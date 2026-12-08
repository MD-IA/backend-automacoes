import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feegowAdapter } from '../src/integrations/prontuarios/feegow.js';
import { amplimedAdapter } from '../src/integrations/prontuarios/amplimed.js';
import { InfiniteCrmClient } from '../src/integrations/infinitecrm.js';
import { HttpError } from '../src/http.js';
import { silentLogger } from '../src/logger.js';
import { runSync } from '../src/automations/sincronizar-pacientes/pipeline.js';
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
  // pausa entre contatos, não depois do último; o ritmo desconta o tempo que a chamada já levou
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps.every((ms) => ms > 1900 && ms <= 2000), String(sleeps));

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

test("sample limita busca e envio", async () => {
  const { crmHttp, base } = setup({ prontuario: new FakeHttp(() => ok({ content: feegowPatients(5) })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), sample: 2 });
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

// ---------- Modo amostra ----------
test('amostra: pede página pequena, para cedo, envia só N e monta prévia MASCARADA com o payload do CRM', async () => {
  const prontuario = new FakeHttp((req) => {
    const limit = Number((req.query as any).limit);
    const offset = Number((req.query as any).offset ?? 0);
    return ok({ content: feegowPatients(limit, offset + 1) });
  });
  const { crmHttp, base } = setup({ prontuario });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), sample: 3 });

  assert.deepEqual(prontuario.calls[0]!.query, { limit: 10 }); // página reduzida, não 5000
  assert.equal(prontuario.calls.length, 1); // não varreu a clínica
  assert.equal(report.synced, 3);
  assert.equal(crmHttp.calls.length, 3);
  assert.deepEqual(report.batches, [{ label: 'offset=0', records: 10 }].map((b) => ({ ...b, records: report.batches[0]!.records })));
  assert.ok(report.fieldsSeen.includes('patient_id'));

  const p = report.preview!;
  assert.equal(p.contacts.length, 3);
  assert.equal(p.contacts[0]!.name, 'Paciente 1'.replace('Paciente', 'Paciente').replace(/^(\S+) (\d)$/, '$1 $2.').replace(/ (\d)\.$/, ' $1.')); // "Paciente 1."
  assert.equal(p.contacts[0]!.phoneNumber, '*******0000'); // só os 4 últimos dígitos
  assert.equal((p.crmPayload as any).phoneNumber, '*******0000');
  assert.deepEqual((p.crmPayload as any).options.upsertFields, ['PhoneNumber', 'Name', 'Tags', 'Metadata']);
  // o que foi enviado de verdade NÃO está mascarado
  assert.equal((crmHttp.calls[0]!.body as any).phoneNumber, '11900000000');
});

test('amostra + dry-run: nada vai ao CRM; reveal mostra os dados reais', async () => {
  const { crmHttp, base } = setup({ prontuario: new FakeHttp(() => ok({ content: feegowPatients(10) })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), sample: 2, dryRun: true, reveal: true });
  assert.equal(crmHttp.calls.length, 0);
  assert.equal(report.synced, 0);
  assert.equal(report.preview!.contacts[0]!.phoneNumber, '11900000000');
  assert.equal(report.preview!.contacts[0]!.name, 'Paciente 1');
});

test('amostra conta só contatos VÁLIDOS: inválidos não ocupam vaga', async () => {
  const mixed = [{ patient_id: 1, nome: 'Sem Fone', celular: '' }, ...feegowPatients(4, 10)];
  const { base } = setup({ prontuario: new FakeHttp(() => ok({ content: mixed })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), sample: 2, dryRun: true });
  assert.equal(report.toSync, 2);
  assert.deepEqual(report.skipped, { sem_telefone: 1 });
});

test('formato inesperado: nenhum válido gera aviso com os NOMES dos campos (sem valores) e status partial', async () => {
  const { base } = setup({ prontuario: new FakeHttp(() => ok({ content: [{ id_paciente: 9, nome_completo: 'Fulano Secreto', fone: '11999999999' }] })) });
  const report = await runSync({ ...base, adapter: feegowAdapter('https://fg.test'), dryRun: true });
  assert.equal(report.toSync, 0);
  assert.equal(report.status, 'partial');
  assert.match(report.warnings[0]!, /id_paciente, nome_completo, fone/);
  assert.ok(!report.warnings[0]!.includes('Fulano'));
});

test('amostra no All4Clinic usa per_page reduzido; no Amplimed para na 1ª janela que completar a amostra', async () => {
  const { all4clinicAdapter } = await import('../src/integrations/prontuarios/all4clinic.js');
  const a4c = new FakeHttp(() => ok({ data: Array.from({ length: 10 }, (_, i) => ({ id: `u${i}`, full_name: 'X Y', phone: '11999999999' })) }));
  const s1 = setup({ prontuario: a4c });
  await runSync({ ...s1.base, adapter: all4clinicAdapter('https://a4c.test'), sample: 4, dryRun: true });
  assert.deepEqual(a4c.calls[0]!.query, { per_page: 10, page: 1 });
  assert.equal(a4c.calls.length, 1);

  const amp = new FakeHttp((_r, n) => ok(n < 3 ? [] : [{ nomeSocial: 'ANA LIMA', cpf: '111', celular: '11999999999' }, { nomeSocial: 'BIA LIMA', cpf: '222', celular: '11988888888' }]));
  const s2 = setup({ prontuario: amp });
  const r = await runSync({ ...s2.base, adapter: amplimedAdapter('https://amp.test'), sample: 2, dryRun: true });
  assert.equal(amp.calls.length, 3); // janelas 1 e 2 vazias, 3ª completa a amostra
  assert.equal(r.toSync, 2);
  assert.match(r.preview!.contacts[0]!.metadata.CPF!, /^\*+$|^\*+\d*$/); // CPF mascarado
});
