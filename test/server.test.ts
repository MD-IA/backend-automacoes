import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { JobRunner } from '../src/jobs.js';
import { silentLogger } from '../src/logger.js';
import { createApp } from '../src/server.js';
import { FakeHttp, feegowPatients, ok } from './helpers.js';

let release!: () => void;
const gate = new Promise<void>((r) => (release = r));
const http = new FakeHttp(async (req) => {
  if (req.url.includes('/patient/list')) {
    await gate; // segura o job "em andamento" para testar o 409
    return ok({ content: feegowPatients(2) });
  }
  return ok({});
});
const runner = new JobRunner(silentLogger, () => http, 0);
const server = createApp({ runner, webhookSecret: 's3cret' });
let base = '';

before(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const post = (path: string, body: unknown, headers: Record<string, string> = { 'x-webhook-secret': 's3cret' }) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

const valid = { conta_id: 'c1', automation_id: 'a1', api_token: '\tTOKEN-FG ', crm_api_token: 'crm', prontuario_type: 'feegow' };

test('health não exige segredo; demais rotas exigem', async () => {
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await post('/sync', valid, {})).status, 401);
  assert.equal((await post('/sync', valid, { 'x-webhook-secret': 'errado' })).status, 401);
});

test('valida o corpo', async () => {
  assert.equal((await post('/sync', { ...valid, api_token: '  ' })).status, 400);
  assert.equal((await post('/sync', { ...valid, crm_api_token: undefined })).status, 400);
  assert.equal((await post('/sync', { ...valid, prontuario_type: 'tasy' })).status, 400);
  assert.equal((await post('/sync', { ...valid, prontuario_type: undefined })).status, 400);
  assert.equal((await post('/webhook/importacao-amplimed', valid)).status, 400); // tipo diferente do path
  assert.equal((await post('/webhook/nao-existe', valid)).status, 404);
});

test('aceita (202), bloqueia duplicata (409), faz trim do token e guarda o resultado', async () => {
  const r1 = await post('/webhook/importacao-fgw', valid);
  assert.equal(r1.status, 202);
  const { jobId } = (await r1.json()) as { jobId: string };

  const r2 = await post('/sync', valid);
  assert.equal(r2.status, 409);

  release();
  let job: any;
  for (let i = 0; i < 50; i++) {
    job = await (await fetch(`${base}/jobs/${jobId}`, { headers: { 'x-webhook-secret': 's3cret' } })).json();
    if (job.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(job.status, 'ok');
  assert.equal(job.report.synced, 2);
  assert.equal(http.calls[0]!.headers?.['X-Access-Token'], 'TOKEN-FG'); // tab/espaço removidos

  // terminou: pode rodar de novo
  assert.equal((await post('/sync', valid)).status, 202);
});
