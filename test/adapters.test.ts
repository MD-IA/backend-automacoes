import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all4clinicAdapter } from '../src/integrations/prontuarios/all4clinic.js';
import { AMPLIMED_WINDOWS, amplimedAdapter } from '../src/integrations/prontuarios/amplimed.js';
import { FEEGOW_PAGE_SIZE, feegowAdapter } from '../src/integrations/prontuarios/feegow.js';
import { collect, ctx, FakeHttp, feegowPatients, ok } from './helpers.js';

// ---------- Feegow ----------
test('Feegow: 1ª chamada sem offset, depois offset de 5000 em 5000, para na página curta', async () => {
  const pages = [feegowPatients(FEEGOW_PAGE_SIZE, 1), feegowPatients(FEEGOW_PAGE_SIZE, 5001), feegowPatients(10, 10001)];
  const http = new FakeHttp((_r, n) => ok({ success: true, content: pages[n - 1] }));
  const batches = await collect(feegowAdapter('https://feegow.test').fetchBatches(ctx(http)));

  assert.deepEqual(batches.map((b) => b.records.length), [5000, 5000, 10]);
  assert.deepEqual(http.calls.map((c) => c.query), [{ limit: 5000 }, { limit: 5000, offset: 5000 }, { limit: 5000, offset: 10000 }]);
  assert.equal(http.calls[0]!.headers?.['X-Access-Token'], 'TOKEN');
  assert.equal(http.calls[0]!.url, 'https://feegow.test/v1/api/patient/list');
});

test('Feegow: página curta logo de cara = 1 requisição só', async () => {
  const http = new FakeHttp(() => ok({ content: feegowPatients(3) }));
  await collect(feegowAdapter('https://feegow.test').fetchBatches(ctx(http)));
  assert.equal(http.calls.length, 1);
});

test('Feegow: se a API ignorar o offset (página repetida) não entra em loop', async () => {
  const same = feegowPatients(FEEGOW_PAGE_SIZE, 1);
  const http = new FakeHttp(() => ok({ content: same }));
  const batches = await collect(feegowAdapter('https://feegow.test').fetchBatches(ctx(http)));
  assert.equal(batches.length, 1);
  assert.equal(http.calls.length, 2);
});

test('Feegow: resposta inválida ou success=false vira erro', async () => {
  const a = feegowAdapter('https://feegow.test');
  await assert.rejects(collect(a.fetchBatches(ctx(new FakeHttp(() => ok({ success: false, message: 'token inválido' }))))), /token inválido/);
  await assert.rejects(collect(a.fetchBatches(ctx(new FakeHttp(() => ok({ foo: 1 }))))), /content/);
});

test('Feegow: normalização', () => {
  const a = feegowAdapter('x');
  const r = a.normalize({ patient_id: 7, nome: 'Ana Souza', celular: '(11) 98888-7777', sexo_id: 2, nascimento: '1985-12-01' });
  assert.deepEqual(r, {
    contact: {
      sourceId: '7',
      name: 'Ana Souza',
      phoneNumber: '11988887777',
      metadata: { sexo: 'Feminino', data_nascimento: '01/12/1985', aniversario: '01/12', patient_id: '7' },
    },
  });
  assert.deepEqual(a.normalize({ patient_id: 1, nome: 'X', celular: '---' }), { skip: 'sem_telefone' });
  assert.deepEqual(a.normalize({ patient_id: 1, nome: ' ', celular: '1199' }), { skip: 'sem_nome' });
  assert.deepEqual(a.normalize({ nome: 'X', celular: '1199' }), { skip: 'sem_id' });
  const semSexo = a.normalize({ patient_id: 1, nome: 'X', celular: '11999999999', sexo_id: 9 }) as { contact: { metadata: Record<string, string> } };
  assert.equal(semSexo.contact.metadata.sexo, 'Não Informado');
  const sexoTexto = a.normalize({ patient_id: 1, nome: 'X', celular: '11999999999', sexo_id: '1' }) as { contact: { metadata: Record<string, string> } };
  assert.equal(sexoTexto.contact.metadata.sexo, 'Masculino');
});

test('Feegow: homônimos sem e-mail NÃO são deduplicados (chave é o id)', () => {
  const a = feegowAdapter('x');
  const c1 = (a.normalize({ patient_id: 1, nome: 'Maria Silva', celular: '11911111111' }) as any).contact;
  const c2 = (a.normalize({ patient_id: 2, nome: 'Maria Silva', celular: '11922222222' }) as any).contact;
  assert.notEqual(a.dedupeKey(c1), a.dedupeKey(c2));
});

// ---------- Amplimed ----------
test('Amplimed: 51 janelas de 89 dias para trás, encostadas umas nas outras', async () => {
  const http = new FakeHttp(() => ok([]));
  const a = amplimedAdapter('https://amp.test', () => new Date('2026-06-10T15:00:00Z'));
  const batches = await collect(a.fetchBatches(ctx(http)));

  assert.equal(batches.length, AMPLIMED_WINDOWS);
  assert.deepEqual(http.calls[0]!.query, { dataAtualizacaoInicial: '2026-03-13', dataAtualizacaoFinal: '2026-06-10' });
  // fim da janela k+1 == início da janela k
  assert.equal((http.calls[1]!.query as any).dataAtualizacaoFinal, (http.calls[0]!.query as any).dataAtualizacaoInicial);
  assert.equal(http.calls[0]!.headers?.['x-authorization'], 'TOKEN');
  assert.equal(http.calls[0]!.headers?.identifier, 'integracao-conex');
  assert.equal(http.calls[0]!.url, 'https://amp.test/pacientes/integration/pattient');
});

test('Amplimed: janela que falha é registrada e as demais continuam', async () => {
  const http = new FakeHttp((_r, n) => {
    if (n === 2) throw new Error('boom');
    if (n === 3) return ok({ erro: 'formato inesperado' });
    return ok(n === 1 ? [{ nomeSocial: 'A' }] : []);
  });
  const c = ctx(http);
  const batches = await collect(amplimedAdapter('https://amp.test').fetchBatches(c));
  assert.equal(batches.length, AMPLIMED_WINDOWS - 2);
  assert.equal(c.failures.length, 2);
  assert.equal(http.calls.length, AMPLIMED_WINDOWS);
});

test('Amplimed: normalização do nome, telefone e datas', () => {
  const a = amplimedAdapter('x');
  const r = a.normalize({ nomeSocial: 'SILVA, JOAO DA', cpf: '123.456.789-00', dataNascimento: '05/11/1962', celular: '(67) 99695-3831' }) as any;
  assert.equal(r.contact.name, 'Joao Da Silva');
  assert.equal(r.contact.phoneNumber, '(67) 99695-3831'); // como o Amplimed entrega
  assert.deepEqual(r.contact.metadata, { CPF: '123.456.789-00', 'data-de-nascimento': '05/11/1962', aniversario: '05/11' });
  assert.ok(!r.contact.sourceId.includes('123'), 'sourceId não pode expor o CPF');
  assert.deepEqual(a.normalize({ nomeSocial: '', celular: '11999999999' }), { skip: 'sem_nome' });
  assert.deepEqual(a.normalize({ nomeSocial: 'Ana', celular: '' }), { skip: 'sem_telefone' });
  const semData = a.normalize({ nomeSocial: 'Ana', celular: '11999999999', dataNascimento: 'lixo' }) as any;
  assert.deepEqual(semData.contact.metadata, { CPF: '', 'data-de-nascimento': '', aniversario: '' });
});

test('Amplimed: mesmo paciente em duas janelas (pontas se tocam) gera a mesma chave', () => {
  const a = amplimedAdapter('x');
  const raw = { nomeSocial: 'Ana Lima', cpf: '111.222.333-44', celular: '11999999999' };
  const k1 = a.dedupeKey((a.normalize(raw) as any).contact);
  const k2 = a.dedupeKey((a.normalize({ ...raw, cpf: '11122233344' }) as any).contact);
  assert.equal(k1, k2);
});

// ---------- All4Clinic ----------
test('All4Clinic: pagina de 100 em 100 até a primeira página vazia (sem teto de 50 páginas)', async () => {
  const mk = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ id: `id-${from + i}`, full_name: 'X', phone: '11999999999' }));
  const http = new FakeHttp((req) => {
    const page = Number((req.query as any).page);
    return ok({ data: page <= 60 ? mk(100, page * 100) : [] }); // 60 páginas = 6000 pacientes (> teto antigo de 5000)
  });
  const batches = await collect(all4clinicAdapter('https://a4c.test').fetchBatches(ctx(http)));
  assert.equal(batches.length, 60);
  assert.equal(http.calls.length, 61);
  assert.deepEqual(http.calls[0]!.query, { per_page: 100, page: 1 });
  assert.equal(http.calls[0]!.headers?.['X-Api-Key'], 'TOKEN');
});

test('All4Clinic: página curta no meio NÃO encerra (só página vazia encerra)', async () => {
  const pages = [[{ id: 'a' }, { id: 'b' }], [{ id: 'c' }], []];
  const http = new FakeHttp((_r, n) => ok({ data: pages[n - 1] }));
  const batches = await collect(all4clinicAdapter('https://a4c.test').fetchBatches(ctx(http)));
  assert.equal(batches.length, 2);
});

test('All4Clinic: API ignorando "page" não gera loop infinito', async () => {
  const http = new FakeHttp(() => ok({ data: [{ id: 'a' }] }));
  const batches = await collect(all4clinicAdapter('https://a4c.test').fetchBatches(ctx(http)));
  assert.equal(batches.length, 1);
});

test('All4Clinic: normalização (telefone cai para whatsapp, gênero, data)', () => {
  const a = all4clinicAdapter('x');
  const r = a.normalize({ id: 'u1', full_name: 'Abdias Mota', phone: null, whatsapp: '+55 (67) 99695-3831', birth_date: '1962-11-05', gender: 'Male' }) as any;
  assert.equal(r.contact.phoneNumber, '5567996953831');
  assert.deepEqual(r.contact.metadata, { sexo: 'Masculino', data_nascimento: '05/11/1962', aniversario: '05/11', patient_id: 'u1' });
  const g = a.normalize({ id: 'u2', full_name: 'Z', phone: '11999999999', gender: null }) as any;
  assert.equal(g.contact.metadata.sexo, 'Não Informado');
  assert.deepEqual(a.normalize({ id: 'u3', full_name: 'Z', phone: null, whatsapp: null }), { skip: 'sem_telefone' });
  assert.deepEqual(a.normalize({ full_name: 'Z', phone: '11999999999' }), { skip: 'sem_id' });
});

// ---------- AsaSaúde ----------
import { ASASAUDE_WINDOW_DAYS, asasaudeAdapter } from '../src/integrations/prontuarios/asasaude.js';
import { getAdapter, isProntuarioId } from '../src/integrations/prontuarios/index.js';

test('AsaSaúde: POST com query (sem corpo), Authorization cru, janelas de 7 dias consecutivas à frente', async () => {
  const http = new FakeHttp(() => ok({ agendamentos: [] }));
  const a = asasaudeAdapter('https://asa.test/api', () => new Date('2026-06-10T15:00:00Z'));
  const batches = await collect(a.fetchBatches(ctx(http)));

  assert.equal(batches.length, 17); // 119 dias / 7
  const c0 = http.calls[0]!;
  assert.equal(c0.method, 'POST');
  assert.equal(c0.body, undefined);
  assert.equal(c0.url, 'https://asa.test/api/api-proximos-agendamento');
  assert.equal(c0.headers?.Authorization, 'TOKEN'); // sem "Bearer"
  assert.deepEqual(c0.query, { data_inicio: '2026-06-10', data_fim: '2026-06-16', envio_final_semana: 0 });
  // janela seguinte começa no dia seguinte ao fim da anterior (sem sobreposição nem buraco)
  assert.equal((http.calls[1]!.query as any).data_inicio, '2026-06-17');
  assert.equal(ASASAUDE_WINDOW_DAYS, 7);
  // nunca chama a rota que MARCA disparo
  assert.ok(http.calls.every((c) => !c.url.includes('disparados') && !c.url.includes('status')));
});

test('AsaSaúde: janela com erro/formato estranho é registrada e as outras seguem', async () => {
  const http = new FakeHttp((_r, n) => {
    if (n === 1) throw new Error('timeout');
    if (n === 2) return ok({ status: 'error', msg: 'Não autorizado.' });
    return ok({ agendamentos: n === 3 ? [{ paciente: 'Ana' }] : [] });
  });
  const c = ctx(http);
  const batches = await collect(asasaudeAdapter('https://asa.test/api').fetchBatches(c));
  assert.equal(c.failures.length, 2);
  assert.equal(batches.length, 17 - 2);
  const msgs: string[] = [];
  await collect(asasaudeAdapter('https://asa.test/api').fetchBatches(ctx(new FakeHttp(() => ok({ status: 'error', msg: 'Não autorizado.' })), { onPartialFailure: (_l, e) => msgs.push((e as Error).message) })));
  assert.match(msgs[0]!, /Não autorizado/);
});

test('AsaSaúde: normalização (telefone só dígitos, CPF válido, nome como veio)', () => {
  const a = asasaudeAdapter('x');
  const r = a.normalize({ id: 12630451, paciente: 'Matheus Souza', telefone1: '(38) 99956-6564', cpf: '529.982.247-25', data: '2026-06-10 09:00:00' }) as any;
  assert.equal(r.contact.name, 'Matheus Souza');
  assert.equal(r.contact.phoneNumber, '38999566564');
  assert.deepEqual(r.contact.metadata, { CPF: '52998224725' });
  assert.ok(!r.contact.sourceId.includes('529'), 'sourceId não pode expor o CPF');
  assert.deepEqual(a.normalize({ paciente: '', telefone1: '38999566564' }), { skip: 'sem_nome' });
  assert.deepEqual(a.normalize({ paciente: 'Ana', telefone1: '' }), { skip: 'sem_telefone' });
});

test('AsaSaúde: CPF placeholder (99999999999) não vira CPF nem junta pacientes diferentes', () => {
  const a = asasaudeAdapter('x');
  const c1 = (a.normalize({ paciente: 'Matheus', telefone1: '(38) 99956-6564', cpf: '99999999999' }) as any).contact;
  const c2 = (a.normalize({ paciente: 'Romeu', telefone1: '(38) 99956-6565', cpf: '99999999999' }) as any).contact;
  assert.equal(c1.metadata.CPF, '');
  assert.notEqual(a.dedupeKey(c1), a.dedupeKey(c2));
});

test('AsaSaúde: mesmo paciente em dois agendamentos (CPF válido ou nome+telefone) deduplica', () => {
  const a = asasaudeAdapter('x');
  const k = (raw: object) => a.dedupeKey((a.normalize(raw) as any).contact);
  assert.equal(k({ paciente: 'Ana', telefone1: '(38) 90000-0001', cpf: '529.982.247-25' }), k({ paciente: 'Ana Maria', telefone1: '(38) 90000-0002', cpf: '52998224725' }));
  assert.equal(k({ paciente: 'Bia', telefone1: '(38) 90000-0003', cpf: '' }), k({ paciente: 'BIA', telefone1: '38900000003' }));
});

test('registro: asasaude é um prontuário válido; medx não', () => {
  assert.ok(isProntuarioId('asasaude'));
  assert.ok(!isProntuarioId('medx'));
});

test('Amplimed: identifier da conta substitui o padrão; vazio volta ao padrão', async () => {
  for (const [id, esperado] of [['integracao-clinica-x', 'integracao-clinica-x'], ['  ', 'integracao-conex'], [null, 'integracao-conex']] as const) {
    const http = new FakeHttp(() => ok([]));
    const a = getAdapter('amplimed', { amplimedIdentifier: id });
    const gen = a.fetchBatches(ctx(http));
    await gen.next();
    assert.equal(http.calls[0]!.headers?.identifier, esperado);
  }
});

test('AsaSaúde: período configurável (lookback + lookahead) em janelas de 7 dias, sem passar do fim', async () => {
  const http = new FakeHttp(() => ok({ agendamentos: [] }));
  const a = asasaudeAdapter('https://asa.test/api', () => new Date('2026-06-10T15:00:00Z'), { lookbackDays: 14, lookaheadDays: 10 });
  const batches = await collect(a.fetchBatches(ctx(http)));
  // período: 2026-05-27 .. 2026-06-19 (hoje-14 até hoje+9)
  assert.deepEqual(batches.map((b) => b.label), ['2026-05-27..2026-06-02', '2026-06-03..2026-06-09', '2026-06-10..2026-06-16', '2026-06-17..2026-06-19']);
  assert.equal((http.calls[0]!.query as any).data_inicio, '2026-05-27');
});

test('AsaSaúde: só passado (lookahead 0) varre apenas até ontem', async () => {
  const http = new FakeHttp(() => ok({ agendamentos: [] }));
  const a = asasaudeAdapter('https://asa.test/api', () => new Date('2026-06-10T15:00:00Z'), { lookbackDays: 7, lookaheadDays: 0 });
  const batches = await collect(a.fetchBatches(ctx(http)));
  assert.deepEqual(batches.map((b) => b.label), ['2026-06-03..2026-06-09']);
});
