import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError, RetryingHttpClient } from '../src/http.js';

const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

function client(responses: Array<Response | Error>, maxRetries = 3) {
  const waits: number[] = [];
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    calls.push(url);
    const r = responses.shift()!;
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  const c = new RetryingHttpClient({ maxRetries, baseMs: 100, maxMs: 1000 }, { fetch: fetchFn, sleep: async (ms) => void waits.push(ms), random: () => 1 });
  return { c, waits, calls };
}

test('tenta de novo em 500 com backoff exponencial e acaba com sucesso', async () => {
  const { c, waits, calls } = client([res(500), res(502), res(200, { ok: 1 })]);
  const r = await c.request({ url: 'https://x.test/a', query: { page: 2 } });
  assert.deepEqual(r.json, { ok: 1 });
  assert.deepEqual(waits, [100, 200]);
  assert.equal(calls[0], 'https://x.test/a?page=2');
});

test('429 respeita Retry-After (em segundos), limitado ao teto', async () => {
  const { c, waits } = client([res(429, {}, { 'retry-after': '0.5' }), res(429, {}, { 'retry-after': '999' }), res(200)]);
  await c.request({ url: 'https://x.test' });
  assert.deepEqual(waits, [500, 1000]);
});

test('4xx (exceto 408/425/429) não tenta de novo', async () => {
  const { c, calls } = client([res(400, { error: 'ruim' })]);
  await assert.rejects(c.request({ url: 'https://x.test/y?token=segredo' }), (e: unknown) => e instanceof HttpError && e.status === 400 && !e.url.includes('segredo'));
  assert.equal(calls.length, 1);
});

test('erro de rede é retentado; esgotando as tentativas lança o último erro', async () => {
  const { c, calls } = client([new Error('ECONNRESET'), new Error('ECONNRESET'), new Error('ECONNRESET')], 2);
  await assert.rejects(c.request({ url: 'https://x.test' }), /ECONNRESET/);
  assert.equal(calls.length, 3);
});

test('5xx esgotando tentativas lança HttpError', async () => {
  const { c } = client([res(503), res(503)], 1);
  await assert.rejects(c.request({ url: 'https://x.test' }), (e: unknown) => e instanceof HttpError && e.status === 503);
});

test('corpo vazio (204) vira json null', async () => {
  const { c } = client([new Response(null, { status: 204 })]);
  assert.equal((await c.request({ url: 'https://x.test' })).json, null);
});

test('backoff com full jitter: espera aleatória entre 0 e o teto da tentativa', async () => {
  const waits: number[] = [];
  const responses = [res(500), res(500), res(200)];
  const c = new RetryingHttpClient({ maxRetries: 3, baseMs: 100, maxMs: 1000 }, { fetch: (async () => responses.shift()!) as unknown as typeof fetch, sleep: async (ms) => void waits.push(ms), random: () => 0.5 });
  await c.request({ url: 'https://x.test' });
  assert.deepEqual(waits, [50, 100]);
});

test('resposta maior que o limite é recusada sem tentar de novo', async () => {
  let calls = 0;
  const big = 'x'.repeat(2000);
  const c = new RetryingHttpClient({ maxRetries: 3, baseMs: 1, maxMs: 1, maxResponseBytes: 1000 }, { fetch: (async () => (calls++, new Response(big, { status: 200 }))) as unknown as typeof fetch, sleep: async () => undefined });
  await assert.rejects(c.request({ url: 'https://x.test' }), /maior que o limite/);
  assert.equal(calls, 1);
});

test('blockPrivateNetwork recusa loopback, rede privada e metadados de nuvem antes de conectar', async () => {
  let calls = 0;
  const c = new RetryingHttpClient({ maxRetries: 0, baseMs: 1, maxMs: 1 }, { fetch: (async () => (calls++, res(200))) as unknown as typeof fetch });
  for (const url of ['http://127.0.0.1:3000/api', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.5/', 'http://[::1]/', 'http://[::ffff:192.168.0.1]/', 'file:///etc/passwd']) {
    await assert.rejects(c.request({ url, blockPrivateNetwork: true }), /bloqueado|http\(s\)/, url);
  }
  assert.equal(calls, 0);
  const pub = new RetryingHttpClient({ maxRetries: 0, baseMs: 1, maxMs: 1 }, { fetch: (async () => (calls++, res(200))) as unknown as typeof fetch, assertPublic: async () => undefined });
  await pub.request({ url: 'https://exemplo.com', blockPrivateNetwork: true });
  assert.equal(calls, 1);
});

test('onStatus recebe o status de cada tentativa (para desacelerar em 429)', async () => {
  const seen: Array<number | undefined> = [];
  const { c } = client([res(429), res(200)]);
  await c.request({ url: 'https://x.test', onStatus: (s) => seen.push(s) });
  assert.deepEqual(seen, [429, 200]);
});
