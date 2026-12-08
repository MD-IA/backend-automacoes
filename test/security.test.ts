import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import { z } from 'zod';
import { silentLogger } from '../src/logger.js';
import { Alerter } from '../src/platform/alerts.js';
import { base32Decode, base32Encode, LoginLimiter, needsRehash, totpAt, totpStep, verifyTotp } from '../src/platform/auth.js';
import { defineAutomation } from '../src/platform/automation.js';
import { createPlatform } from '../src/platform/platform.js';
import { Registry } from '../src/platform/registry.js';
import { createApp } from '../src/server.js';
import { clientIp, isHttps, TrustedProxies } from '../src/server-util.js';
import { isServiceRoleKey } from '../src/config.js';

const abertos: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of abertos) await c().catch(() => undefined);
});

const auto = defineAutomation({
  id: 'recebe',
  name: 'Recebe',
  version: '1.0.0',
  input: z.object({ x: z.string().optional() }),
  triggers: { inbound: { idempotencyKey: (b) => (b as { id?: string }).id } },
  async run(ctx) {
    ctx.item('p1', 'ok', { label: 'Maria Souza Lima', detail: '11987654321 · CPF 12345678901' });
    return { summary: { ok: true } };
  },
});

async function boot() {
  const registry = new Registry();
  registry.register(auto);
  const sent: string[] = [];
  const alerter = new Alerter({ url: 'https://alertas.test/hook', log: silentLogger, fetchImpl: (async (_u: string, init: { body: string }) => (sent.push(init.body), new Response('ok'))) as unknown as typeof fetch });
  const platform = await createPlatform({ dbPath: ':memory:', secretKey: 'chave-mestra-de-teste-bem-comprida-1', registry, log: silentLogger, alerter, makeHttp: () => ({ request: async () => ({ status: 200, json: {} }) }) });
  const server = createApp({ platform, webhookSecret: 's3cret', webDir: undefined });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.close();
    await platform.stop();
  };
  abertos.push(close);
  const client = () => {
    let cookie = '';
    let csrf = '';
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const h: Record<string, string> = { ...headers };
      if (cookie) h.cookie = cookie;
      if (csrf && method !== 'GET') h['x-csrf-token'] = csrf;
      if (body !== undefined) h['content-type'] = 'application/json';
      const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* não é JSON */
      }
      return { status: res.status, json, text, headers: res.headers };
    };
    const login = async (username: string, password = 'senha-bem-grande-1', code?: string) => {
      const r = await call('POST', '/api/login', { username, password, code });
      const set = r.headers.get('set-cookie');
      if (r.status === 200 && set) {
        cookie = set.split(';')[0]!;
        csrf = r.json.csrf;
      }
      return r;
    };
    return { call, login };
  };
  return { platform, base, close, client, sent };
}

test('perfis: viewer só lê e vê dados mascarados; operator dispara mas não mexe em credenciais; admin vê auditoria', async () => {
  const t = await boot();
  const { auth, instances, engine } = t.platform;
  await auth.createUser('chefe', 'senha-bem-grande-1', Date.now(), 'admin');
  await auth.createUser('opera', 'senha-bem-grande-1', Date.now(), 'operator');
  await auth.createUser('olha', 'senha-bem-grande-1', Date.now(), 'viewer');
  instances.create({ id: 'inst', automationId: 'recebe', name: 'Inst' });
  const run = await engine.start({ automationId: 'recebe', instanceId: 'inst', trigger: 'manual' }).done;

  const viewer = t.client();
  assert.equal((await viewer.login('olha')).json.user.role, 'viewer');
  assert.equal((await viewer.call('POST', '/api/instances/inst/run', {})).status, 403);
  assert.equal((await viewer.call('POST', '/api/connections', { system: 'x', name: 'x', secrets: { token: 'y' } })).status, 403);
  const items = (await viewer.call('GET', `/api/runs/${run.id}/items`)).json.items;
  assert.equal(items[0].label, 'Maria S. L.');
  assert.ok(!items[0].detail.includes('987654321') && !items[0].detail.includes('12345678901'), items[0].detail);
  const csv = await viewer.call('GET', `/api/runs/${run.id}/items.csv`);
  assert.ok(!csv.text.includes('12345678901'), 'CSV do viewer também mascarado');
  const inst = (await viewer.call('GET', '/api/instances/inst')).json;
  assert.equal(inst.webhookPath, null, 'token do webhook é só do admin');
  assert.equal((await viewer.call('GET', '/api/audit')).status, 403);

  const op = t.client();
  await op.login('opera');
  assert.equal((await op.call('POST', '/api/instances/inst/run', {})).status, 202);
  assert.equal((await op.call('POST', '/api/connections', { system: 'x', name: 'x', secrets: { token: 'y' } })).status, 403);
  assert.equal((await op.call('PATCH', '/api/instances/inst', { name: 'novo' })).status, 403);
  assert.equal((await op.call('POST', '/api/instances/inst/rotate-token')).status, 403);

  const adm = t.client();
  await adm.login('chefe');
  assert.ok((await adm.call('GET', '/api/instances/inst')).json.webhookPath.startsWith('/hooks/inst/'));
  const audit = (await adm.call('GET', '/api/audit')).json.items as Array<{ action: string; username: string }>;
  const acts = audit.map((a) => `${a.username}:${a.action}`);
  for (const a of ['olha:login', 'opera:login', 'opera:execucao.disparada', 'olha:execucao.csv-exportado', 'chefe:login']) assert.ok(acts.includes(a), `${a} em ${acts.join(', ')}`);
  await t.close();
});

test('MFA: senha certa pede o código; código certo entra; o MESMO código não serve duas vezes', async () => {
  const t = await boot();
  const u = await t.platform.auth.createUser('ana', 'senha-bem-grande-1');
  const { secret, uri } = t.platform.auth.enableMfa(u.id);
  assert.match(uri, /^otpauth:\/\/totp\/Automacoes%3Aana\?secret=/);
  const c = t.client();
  const first = await c.login('ana');
  assert.equal(first.status, 401);
  assert.equal(first.json.mfaRequired, true);
  assert.equal((await c.login('ana', 'senha-bem-grande-1', '000000')).status, 401);
  const code = totpAt(base32Decode(secret), totpStep(Date.now()));
  const ok = await c.login('ana', 'senha-bem-grande-1', code);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.user.mfa, true);
  assert.equal((await t.client().login('ana', 'senha-bem-grande-1', code)).status, 401, 'replay do código recusado');
  // O segredo fica cifrado no banco
  const raw = t.platform.db.get<{ totp_secret: Uint8Array }>('SELECT totp_secret FROM users WHERE id = ?', u.id)!;
  assert.ok(!Buffer.from(raw.totp_secret).toString('latin1').includes(secret));
  await t.close();
});

test('TOTP: vetores da RFC 6238 (SHA-1) e janela de ±1 passo', () => {
  const key = Buffer.from('12345678901234567890');
  assert.equal(totpAt(key, Math.floor(59 / 30)), '287082');
  assert.equal(totpAt(key, Math.floor(1111111109 / 30)), '081804');
  assert.equal(totpAt(key, Math.floor(1234567890 / 30)), '005924');
  assert.equal(base32Decode(base32Encode(key)).toString(), key.toString());
  const now = 1_700_000_000_000;
  const prev = totpAt(key, totpStep(now) - 1);
  assert.equal(verifyTotp(key, prev, now, null), totpStep(now) - 1);
  assert.equal(verifyTotp(key, totpAt(key, totpStep(now) - 3), now, null), null);
  assert.equal(verifyTotp(key, prev, now, totpStep(now)), null, 'passo já usado');
});

test('senhas: hash antigo (N=2^14) continua válido e é refeito com o custo novo no login', async () => {
  const t = await boot();
  const { scryptSync, randomBytes } = await import('node:crypto');
  const salt = randomBytes(16);
  const old = `scrypt:16384:8:1:${salt.toString('base64')}:${scryptSync('senha-bem-grande-1', salt, 32, { N: 16384, r: 8, p: 1 }).toString('base64')}`;
  t.platform.db.run("INSERT INTO users (username, password_hash, created_at) VALUES ('velho', ?, ?)", old, Date.now());
  assert.ok(needsRehash(old));
  assert.equal((await t.client().login('velho')).status, 200);
  const now = t.platform.db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE username = 'velho'")!.password_hash;
  assert.ok(now.startsWith('scrypt:32768:'), now);
  assert.equal((await t.client().login('velho')).status, 200);
  await t.close();
});

test('limite por conta: 10 erros vindos de IPs diferentes trancam a conta por 60 s', () => {
  let now = 0;
  const l = new LoginLimiter(15 * 60_000, () => now);
  for (let i = 0; i < 9; i++) l.fail(`10.0.0.${i}`, 'ana');
  assert.equal(l.retryAfter('10.9.9.9', 'ana'), 0);
  l.fail('10.0.0.99', 'ana');
  assert.equal(l.retryAfter('10.9.9.9', 'ana'), 60);
  now += 61_000;
  assert.equal(l.retryAfter('10.9.9.9', 'ana'), 0);
});

test('Origin: null e Sec-Fetch-Site: cross-site são recusados (mesmo no login)', async () => {
  const t = await boot();
  await t.platform.auth.createUser('ana', 'senha-bem-grande-1');
  const c = t.client();
  assert.equal((await c.call('POST', '/api/login', { username: 'ana', password: 'senha-bem-grande-1' }, { origin: 'null' })).status, 403);
  assert.equal((await c.call('POST', '/api/login', { username: 'ana', password: 'senha-bem-grande-1' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await c.login('ana')).status, 200);
  await t.close();
});

test('proxies confiáveis: X-Forwarded-For só vale vindo do proxy, e é lido da direita para a esquerda', () => {
  const req = (remote: string, xff?: string, proto?: string) => ({ socket: { remoteAddress: remote }, headers: { 'x-forwarded-for': xff, 'x-forwarded-proto': proto } }) as unknown as IncomingMessage;
  const tp = new TrustedProxies(['loopback', 'private']);
  assert.equal(clientIp(req('203.0.113.9', '1.2.3.4'), tp), '203.0.113.9', 'cliente direto não escolhe o próprio IP');
  assert.equal(clientIp(req('127.0.0.1', '198.51.100.7'), tp), '198.51.100.7');
  assert.equal(clientIp(req('::ffff:172.18.0.2', '6.6.6.6, 198.51.100.7'), tp), '198.51.100.7', 'o IP inventado à esquerda é ignorado');
  assert.equal(clientIp(req('127.0.0.1', '198.51.100.7, 10.0.0.5'), tp), '198.51.100.7', 'pula proxies internos');
  assert.equal(isHttps(req('203.0.113.9', undefined, 'https'), tp), false, 'cliente direto não finge HTTPS');
  assert.equal(isHttps(req('127.0.0.1', undefined, 'https'), tp), true);
  assert.equal(clientIp(req('10.1.1.1', '198.51.100.7'), new TrustedProxies([])), '10.1.1.1');
  assert.throws(() => new TrustedProxies(['nao-e-ip']), /TRUSTED_PROXIES/);
});

test('/health/ready, webhook com token no header e alerta de execução que falhou', async () => {
  const t = await boot();
  const ready = await fetch(`${t.base}/health/ready`);
  assert.equal(ready.status, 200);
  assert.equal(((await ready.json()) as { db: boolean }).db, true);

  const inst = t.platform.instances.create({ id: 'inst', automationId: 'recebe', name: 'Inst', enabled: true });
  const hook = (token: string) => fetch(`${t.base}/hooks/inst`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-token': token }, body: JSON.stringify({ id: 'm1' }) });
  assert.equal((await hook('errado')).status, 404);
  assert.equal((await hook(inst.webhookToken)).status, 202);

  t.platform.alerter.onRunFinished({ id: 'r9', automationId: 'recebe', instanceId: 'inst', status: 'failed', error: 'CRM recusou o token', itemsOk: 0, itemsFailed: 0 } as never);
  t.platform.alerter.onRunFinished({ id: 'r10', automationId: 'recebe', instanceId: 'inst', status: 'failed', error: 'de novo', itemsOk: 0, itemsFailed: 0 } as never);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(t.sent.length, 1, 'o mesmo alerta não se repete dentro da janela');
  assert.match(t.sent[0]!, /recusou o token/);
  await t.close();
});

test('SUPABASE_KEY: detecta chave service_role (acesso total)', () => {
  const jwt = (p: object) => `x.${Buffer.from(JSON.stringify(p)).toString('base64url')}.y`;
  assert.equal(isServiceRoleKey(jwt({ role: 'service_role' })), true);
  assert.equal(isServiceRoleKey(jwt({ role: 'anon' })), false);
  assert.equal(isServiceRoleKey('sb_publishable_abc'), false);
});
