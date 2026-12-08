import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeProntuario, PainelClient, parseContaConfig } from '../src/integrations/painel.js';

test('normalizeProntuario: como o painel salva (nome em minúsculas) → id do hub', () => {
  assert.equal(normalizeProntuario('feegow'), 'feegow');
  assert.equal(normalizeProntuario('AsaSaúde'), 'asasaude');
  assert.equal(normalizeProntuario('asasaúde'), 'asasaude');
  assert.equal(normalizeProntuario('All4Clinic'), 'all4clinic');
  assert.equal(normalizeProntuario('Hi Doctor'), 'hidoctor');
  assert.equal(normalizeProntuario(''), null);
  assert.equal(normalizeProntuario(null), null);
});

test('parseContaConfig: campos vazios viram null, variáveis viram texto, lista ativa só com strings', () => {
  const c = parseContaConfig({
    conta_id: 'c1', prontuario_type: 'Feegow', api_token: '  tok  ', crm_api_token: '', amplimed_identifier: null,
    active_automations: ['a', 3, 'b'], variables: { dias: 30, vazio: '', nada: null }, automation: { id: 'a', name: 'Sincronizar' },
  }, 'c1')!;
  assert.deepEqual(c, {
    contaId: 'c1', prontuario: 'feegow', apiToken: 'tok', crmToken: null, amplimedIdentifier: null,
    activeAutomations: ['a', 'b'], variables: { dias: '30' }, automation: { id: 'a', name: 'Sincronizar' },
  });
  assert.equal(parseContaConfig(null, 'c1'), null, 'conta sem configuração');
});

const fakeFetch = (handler: (url: string, init: RequestInit) => Response | Promise<Response>) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return { f, calls };
};

test('PainelClient.getConta: chama a RPC com a service key; 404 explica a migração; 401 explica a chave; 5xx tenta de novo', async () => {
  const ok = fakeFetch(() => Response.json({ conta_id: 'c1', prontuario_type: 'amplimed', api_token: 'x' }));
  const c = new PainelClient({ url: 'https://p.supabase.co/', serviceKey: 'service-key', fetch: ok.f });
  const conta = await c.getConta('c1', 'auto-1');
  assert.equal(conta!.prontuario, 'amplimed');
  assert.equal(ok.calls[0]!.url, 'https://p.supabase.co/rest/v1/rpc/hub_conta_config');
  assert.deepEqual(JSON.parse(String(ok.calls[0]!.init.body)), { p_conta_id: 'c1', p_automation_id: 'auto-1' });
  const h = ok.calls[0]!.init.headers as Record<string, string>;
  assert.equal(h.apikey, 'service-key');
  assert.equal(h.authorization, 'Bearer service-key');

  const nf = fakeFetch(() => new Response('{}', { status: 404 }));
  await assert.rejects(new PainelClient({ url: 'https://p', serviceKey: 'k', fetch: nf.f }).getConta('c1'), /aplique a migração/);
  assert.equal(nf.calls.length, 1, '4xx não tenta de novo');
  const un = fakeFetch(() => new Response('{}', { status: 401 }));
  await assert.rejects(new PainelClient({ url: 'https://p', serviceKey: 'k', fetch: un.f }).getConta('c1'), /PAINEL_SUPABASE_SERVICE_KEY/);

  let n = 0;
  const flaky = fakeFetch(() => (++n < 2 ? new Response('erro', { status: 503 }) : Response.json(null)));
  assert.equal(await new PainelClient({ url: 'https://p', serviceKey: 'k', fetch: flaky.f }).getConta('c1'), null);
  assert.equal(flaky.calls.length, 2);
});

test('PainelClient.verifyUser: confere no Supabase Auth com o token do usuário e guarda em cache', async () => {
  const { f, calls } = fakeFetch((_u, init) =>
    (init.headers as Record<string, string>).authorization === 'Bearer jwt-bom' ? Response.json({ id: 'u1', email: 'a@b.c' }) : new Response('{}', { status: 401 }),
  );
  const c = new PainelClient({ url: 'https://p.supabase.co', serviceKey: 'k', fetch: f });
  assert.deepEqual(await c.verifyUser('jwt-bom'), { id: 'u1', email: 'a@b.c' });
  assert.deepEqual(await c.verifyUser('jwt-bom'), { id: 'u1', email: 'a@b.c' });
  assert.equal(calls.length, 1, 'segunda vez veio do cache');
  assert.equal(calls[0]!.url, 'https://p.supabase.co/auth/v1/user');
  assert.equal(await c.verifyUser('jwt-ruim'), null);
  assert.equal(await c.verifyUser(''), null);
});
