import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertAllowedCrmUrl } from '../src/integrations/infinitecrm.js';
import { assertPublicHttpUrl, isPrivateAddress } from '../src/util/net-guard.js';
import { Pacer } from '../src/util/pacer.js';

test('Pacer: respeita o intervalo, dobra com 429/5xx/rede e volta ao mínimo com sucessos', async () => {
  let now = 0;
  const sleeps: number[] = [];
  const p = new Pacer(500, async (ms) => void (sleeps.push(ms), (now += ms)), 30_000, () => now);
  await p.wait(); // 1ª: não espera
  await p.wait();
  assert.deepEqual(sleeps, [500]);
  now += 800; // a chamada demorou mais que o intervalo: não espera nada
  await p.wait();
  assert.deepEqual(sleeps, [500]);

  p.observe(429);
  assert.equal(p.intervalMs, 1000, 'sobrecarga: no mínimo 1 s');
  p.observe(503);
  p.observe(undefined);
  assert.equal(p.intervalMs, 4000);
  for (let i = 0; i < 20; i++) p.observe(200);
  assert.ok(p.intervalMs < 1000);
  for (let i = 0; i < 100; i++) p.observe(201);
  assert.equal(p.intervalMs, 500, 'nunca abaixo do mínimo');
  p.observe(400);
  assert.equal(p.intervalMs, 500, '4xx (erro do dado) não mexe no ritmo');
  for (let i = 0; i < 20; i++) p.throttled();
  assert.equal(p.intervalMs, 30_000, 'teto');
});

test('rede interna é bloqueada (SSRF), inclusive via DNS e IPv6 mapeado', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '2001:4860:4860::8888', '172.32.0.1']) assert.equal(isPrivateAddress(ip), false, ip);
  await assert.rejects(assertPublicHttpUrl('http://metadata.interno/', async () => ['169.254.169.254']), /rede interna|privad|bloquead/i);
  await assert.rejects(assertPublicHttpUrl('file:///etc/passwd', async () => ['8.8.8.8']));
  await assertPublicHttpUrl('https://exemplo.com/', async () => ['93.184.216.34']);
});

test('URL do CRM: só https e hosts da lista (com curinga de subdomínio)', () => {
  const allowed = ['api.crm.infinitegear.app', '*.infinitegear.app'];
  assertAllowedCrmUrl('https://api.crm.infinitegear.app/x', allowed);
  assertAllowedCrmUrl('https://outro.infinitegear.app', allowed);
  assert.throws(() => assertAllowedCrmUrl('http://api.crm.infinitegear.app', allowed), /https/);
  assert.throws(() => assertAllowedCrmUrl('https://infinitegear.app.atacante.test', allowed), /não permitido/);
  assert.throws(() => assertAllowedCrmUrl('https://xinfinitegear.app', allowed), /não permitido/);
});
