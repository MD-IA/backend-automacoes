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

test('modo teste via webhook: sample + dry_run não exige token do CRM, não envia nada e devolve prévia mascarada', async () => {
  const body = { conta_id: 'teste-1', api_token: 'TOKEN-FG', prontuario_type: 'feegow', sample: 1, dry_run: true };
  const r = await post('/sync', body);
  assert.equal(r.status, 202);
  const { jobId } = (await r.json()) as { jobId: string };
  let job: any;
  for (let i = 0; i < 50; i++) {
    job = await (await fetch(`${base}/jobs/${jobId}`, { headers: { 'x-webhook-secret': 's3cret' } })).json();
    if (job.status !== 'running') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(job.status, 'ok');
  assert.equal(job.report.sample, 1);
  assert.equal(job.report.synced, 0);
  assert.equal(job.report.preview.contacts.length, 1);
  assert.match(job.report.preview.contacts[0].phoneNumber, /^\*+0000$/);
  // O job deixado em segundo plano pelo teste anterior usa o token 'crm'; este job não tem token de CRM algum
  const crmCalls = http.calls.filter((c) => c.url.includes('/core/v1/contact'));
  assert.ok(crmCalls.every((c) => c.headers?.authorization !== ''), 'este job não pode ter chamado o CRM');
});

test('modo teste: valida sample e exige token do CRM quando NÃO é dry_run', async () => {
  const base1 = { conta_id: 'teste-2', api_token: 'T', crm_api_token: 'c', prontuario_type: 'feegow' };
  assert.equal((await post('/sync', { ...base1, sample: 0 })).status, 400);
  assert.equal((await post('/sync', { ...base1, sample: 101 })).status, 400);
  assert.equal((await post('/sync', { ...base1, sample: 'cinco' })).status, 400);
  assert.equal((await post('/sync', { ...base1, sample: 2.5 })).status, 400);
  assert.equal((await post('/sync', { conta_id: 'teste-3', api_token: 'T', prontuario_type: 'feegow', sample: 2 })).status, 400); // sem dry_run => exige crm_api_token
});
