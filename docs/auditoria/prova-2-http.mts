// Rodar (na raiz do repositório): CRM_DELAY_MS=0 npx tsx docs/auditoria/prova-2-http.mts
// PoC 3: X-Forwarded-For forjado anula o bloqueio de login.  PoC 4: Origin "null" -> 500.
// PoC 5: /jobs/<id> devolve nome/telefone/CPF SEM máscara (reveal: true fixo na automação).
// PoC 6: CRM retornando 401 para tudo: a sincronização não para cedo.
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { silentLogger } from '../../src/logger.js';
import { createPlatform } from '../../src/platform/platform.js';
import { createApp } from '../../src/server.js';
import type { HttpRequest } from '../../src/types.js';

const AUTOMATIONS = fileURLToPath(new URL('../../src/automations', import.meta.url));
let crmCalls = 0;
const http = {
  async request(r: HttpRequest) {
    if (r.url.includes('/core/v1/contact')) {
      crmCalls++;
      const { HttpError } = await import('../../src/http.js');
      if ((r.headers?.authorization ?? '') === 'token-crm-revogado') throw new HttpError(401, '{"message":"Unauthorized"}', r.url);
      return { status: 200, json: {} };
    }
    return { status: 200, json: { content: Array.from({ length: 50 }, (_, i) => ({ patient_id: i + 1, nome: `Maria Real ${i}`, celular: '(38) 99956-65' + String(i).padStart(2, '0'), sexo_id: 2, nascimento: '1980-01-02' })) } };
  },
};
process.env.CRM_DELAY_MS = '0';
const platform = await createPlatform({ dbPath: ':memory:', secretKey: 'chave-mestra-de-teste-bem-comprida-1', automationsDir: AUTOMATIONS, log: silentLogger, makeHttp: () => http });
await platform.auth.createUser('admin', 'senha-correta-123');
const server = createApp({ platform, webhookSecret: 's3cret' });
await new Promise<void>((r) => server.listen(0, r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// PoC 3
const statuses: number[] = [];
for (let i = 0; i < 40; i++) {
  const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.0.${i}.1` }, body: JSON.stringify({ username: 'admin', password: 'chute-' + i }) });
  statuses.push(r.status);
}
const sameIp: number[] = [];
for (let i = 0; i < 6; i++) sameIp.push((await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'x' + i }) })).status);
console.log(`[3] 40 senhas erradas, XFF trocando a cada tentativa: ${[...new Set(statuses)].join(',')} (nenhum 429). Mesmo IP sem XFF: ${sameIp.join(',')}`);

// PoC 4
const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4' }, body: JSON.stringify({ username: 'admin', password: 'senha-correta-123' }) });
const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
const { csrf } = (await login.json()) as { csrf: string };
const r4 = await fetch(base + '/api/logout', { method: 'POST', headers: { cookie, origin: 'null', 'x-csrf-token': csrf } });
console.log(`[4] POST com "Origin: null" -> ${r4.status} ${await r4.text()}`);

// PoC 5
const H = { 'x-webhook-secret': 's3cret', 'content-type': 'application/json' };
const job = (await (await fetch(base + '/webhook/importacao-fgw', { method: 'POST', headers: H, body: JSON.stringify({ conta_id: 'c1', api_token: 'tok-feegow-123', crm_api_token: 'tok-crm-123', sample: 3, dry_run: true }) })).json()) as { jobId: string };
await new Promise((r) => setTimeout(r, 300));
const j = (await (await fetch(base + '/jobs/' + job.jobId, { headers: H })).json()) as { report: { preview?: { contacts: unknown[] } } };
console.log('[5] /jobs preview:', JSON.stringify(j.report.preview?.contacts?.[0]));

// PoC 6
const job6 = (await (await fetch(base + '/webhook/importacao-fgw', { method: 'POST', headers: H, body: JSON.stringify({ conta_id: 'c2', api_token: 'tok-feegow-123', crm_api_token: 'token-crm-revogado' }) })).json()) as { jobId: string };
await new Promise((r) => setTimeout(r, 500));
const r6 = platform.runs.get(job6.jobId)!;
console.log(`[6] token do CRM revogado (401): status=${r6.status}, chamadas ao CRM=${crmCalls - 0}, itens com falha=${r6.itemsFailed} — sem parada antecipada`);

server.close();
await platform.stop();
