import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all4clinicAdapter } from '../src/adapters/all4clinic.js';
import { AMPLIMED_WINDOWS, amplimedAdapter } from '../src/adapters/amplimed.js';
import { FEEGOW_PAGE_SIZE, feegowAdapter } from '../src/adapters/feegow.js';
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
