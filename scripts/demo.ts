/**
 * Demonstração local: sobe o servidor com um banco FALSO de 30 dias de execuções, para ver a interface.
 *   npm run build && npm run demo      -> http://localhost:3100   (usuário: demo / senha: demo-senha-123)
 * Nada aqui é real: nomes, telefones e erros são sintéticos. O banco fica em .demo/ (ignorado pelo git).
 */
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { createLogger } from '../src/logger.js';
import { defineAutomation } from '../src/platform/automation.js';
import { createPlatform } from '../src/platform/platform.js';
import { Registry } from '../src/platform/registry.js';
import { createApp } from '../src/server.js';
import syncAutomation from '../src/automations/sincronizar-pacientes/index.js';
import pingAutomation from '../src/automations/ping-http/index.js';

const DAY = 86_400_000;
let seed = 20261208;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)]!;
const between = (a: number, b: number) => Math.floor(a + rnd() * (b - a + 1));

const NOMES = ['Ana', 'Bruno', 'Carla', 'Diego', 'Elisa', 'Fábio', 'Gabriela', 'Hugo', 'Isabela', 'João', 'Karina', 'Lucas', 'Marina', 'Nicolas', 'Olívia', 'Paulo', 'Rafaela', 'Sérgio', 'Tatiane', 'Vinícius'];
const SOBRENOMES = ['Silva', 'Souza', 'Oliveira', 'Santos', 'Lima', 'Pereira', 'Costa', 'Rodrigues', 'Almeida', 'Nascimento', 'Carvalho', 'Ribeiro', 'Martins', 'Araújo', 'Barbosa', 'Conceição'];
const nome = () => `${pick(NOMES)} ${pick(SOBRENOMES)} ${pick(SOBRENOMES)}`;
const fone = () => `${pick(['11', '31', '38', '67', '71'])}9${between(10000000, 99999999)}`;

// ── automações extras só para a demonstração (as futuras de verdade) ──
const confirmacao = defineAutomation({ id: 'confirmacao-consulta', name: 'Confirmação de consulta', description: 'Avisa os pacientes sobre consultas marcadas (demonstração).', version: '1.3.0', triggers: { schedule: true }, async run() {} });
const midia = defineAutomation({
  id: 'midia-prontuario',
  name: 'Mídia do paciente → prontuário',
  description: 'Quando um paciente envia uma mídia pelo WhatsApp, anexa ao prontuário (demonstração).',
  version: '0.9.2',
  input: z.object({ messageId: z.string() }),
  triggers: { inbound: { idempotencyKey: (b) => (b as { messageId?: string }).messageId } },
  async run() {},
});
const longa = defineAutomation({
  id: 'sincronizacao-longa-demo',
  name: 'Sincronização longa (demo ao vivo)',
  description: 'Roda de verdade por alguns minutos para você ver o andamento ao vivo.',
  version: '1.0.0',
  async run(ctx) {
    const total = 240;
    await ctx.step('Buscar pacientes no prontuário', async () => {
      await ctx.sleep(1500);
      ctx.log.info('Lote recebido', { lote: 'offset=0', registros: total });
    });
    await ctx.step('Enviar contatos ao CRM', async () => {
      for (let i = 1; i <= total; i++) {
        await ctx.sleep(1200);
        const bad = i % 37 === 0;
        ctx.item(String(5000 + i), bad ? 'failed' : 'ok', { label: nome(), detail: fone(), error: bad ? 'HTTP 400 {"msg":"telefone inválido para o CRM"}' : undefined });
        if (bad) ctx.log.error('POST api.crm.exemplo/core/v1/contact → 400', { status: 400, response: '{"msg":"telefone inválido para o CRM"}' });
        ctx.progress(i, total, 'contatos enviados');
      }
    });
    return { status: 'ok', summary: { enviados: total } };
  },
});

const registry = new Registry();
for (const d of [syncAutomation, pingAutomation, confirmacao, midia, longa]) registry.register(d);

rmSync('.demo', { recursive: true, force: true });
const platform = await createPlatform({ dbPath: resolve('.demo/app.db'), secretKey: 'chave-da-demonstracao-nao-e-segredo-123', registry, log: createLogger({ app: 'demo' }) });
const { runs, instances, connections, inbox, auth } = platform;
await auth.createUser('demo', 'demo-senha-123');

// ── conexões e instâncias ──
const clinicas = [
  { id: 'dorta', nome: 'Clínica Dorta', sys: 'feegow', cron: '0 6 * * *' },
  { id: 'aurora', nome: 'Clínica Aurora', sys: 'amplimed', cron: '30 5 * * *' },
  { id: 'vida', nome: 'Clínica Vida', sys: 'all4clinic', cron: '0 7 * * *' },
  { id: 'asa', nome: 'Asa Saúde', sys: 'asasaude', cron: '15 6 * * *' },
] as const;
for (const c of clinicas) {
  connections.create({ id: `${c.sys}-${c.id}`, system: c.sys, name: `${c.sys} · ${c.nome}`, secrets: { token: `token-${c.id}-demonstracao` } });
  connections.create({ id: `crm-${c.id}`, system: 'infinitecrm', name: `InfiniteCRM · ${c.nome}`, secrets: { token: `crm-${c.id}-demonstracao` }, config: { baseUrl: 'https://api.crm.exemplo.test' } });
  instances.create({ id: `sync-${c.id}`, automationId: 'sincronizar-pacientes', name: c.nome, scope: `clinica-${c.id}`, enabled: true, connections: { prontuario: `${c.sys}-${c.id}`, crm: `crm-${c.id}` }, scheduleCron: c.cron });
  instances.setNextRun(`sync-${c.id}`, Date.now() + between(1, 20) * 3600_000);
  instances.create({ id: `confirma-${c.id}`, automationId: 'confirmacao-consulta', name: c.nome, scope: `clinica-${c.id}`, enabled: c.id !== 'vida', scheduleCron: '*/30 8-18 * * 1-5' });
  instances.setNextRun(`confirma-${c.id}`, Date.now() + between(5, 28) * 60_000);
}
instances.create({ id: 'midia-dorta', automationId: 'midia-prontuario', name: 'Clínica Dorta', scope: 'clinica-dorta', enabled: true });
instances.create({ id: 'midia-aurora', automationId: 'midia-prontuario', name: 'Clínica Aurora', scope: 'clinica-aurora', enabled: false });
instances.create({ id: 'ping-site', automationId: 'ping-http', name: 'Site institucional', config: { url: 'https://exemplo.test/saude' }, enabled: true, scheduleCron: '*/15 * * * *' });

// ── 30 dias de execuções ──
const now = Date.now();
const ERROS_ITEM = ['HTTP 400 {"msg":"telefone inválido para o CRM"}', 'HTTP 400 {"msg":"nome muito longo"}', 'HTTP 409 {"msg":"contato duplicado com outro telefone"}'];

function seedSync(c: (typeof clinicas)[number], at: number, kind: 'ok' | 'partial' | 'failed' | 'ignored') {
  const id = crypto.randomUUID();
  const trig = rnd() < 0.15 ? 'webhook' : 'schedule';
  runs.create({ id, automationId: 'sincronizar-pacientes', automationVersion: '2.0.0', instanceId: `sync-${c.id}`, scope: `clinica-${c.id}`, trigger: trig, input: trig === 'webhook' ? { prontuario: c.sys, conta_id: `conta-${c.id}`, api_token: '[censurado]', crm_api_token: '[censurado]' } : {}, now: at });
  runs.setRunning(id, at + 800);
  const E = (ms: number, level: 'info' | 'warn' | 'error', kind: 'log' | 'step' | 'http' | 'system', message: string, data?: unknown, step?: string) => runs.addEvent({ runId: id, ts: at + ms, level, kind, message, data, step });
  E(800, 'info', 'system', `Execução iniciada (gatilho: ${trig}, instância: sync-${c.id})`);
  E(900, 'info', 'step', '▶ Buscar pacientes no prontuário');
  const total = between(180, 2600);
  if (kind === 'failed' && rnd() < 0.5) {
    E(1500, 'error', 'http', `GET api.${c.sys}.exemplo/v1/patients → 401 (212ms)`, { method: 'GET', status: 401, ms: 212, attempt: 1, response: '{"success":false,"message":"token inválido"}' });
    E(1600, 'error', 'step', '✖ Buscar pacientes no prontuário: Feegow recusou a requisição: token inválido (700ms)');
    E(1700, 'error', 'system', 'Falhou: Feegow recusou a requisição: token inválido');
    runs.finish(id, { status: 'failed', error: 'Feegow recusou a requisição: token inválido', itemsOk: 0, itemsFailed: 0, itemsSkipped: 0, now: at + 1700 });
    return;
  }
  E(1400, 'info', 'http', `GET api.${c.sys}.exemplo/v1/patients → 200 (${between(300, 1800)}ms)`, { method: 'GET', status: 200, bytes: total * 310, attempt: 1 });
  E(1500, 'info', 'log', 'Lote recebido', { lote: 'offset=0', registros: total });
  E(1600, 'info', 'step', `✔ Buscar pacientes no prontuário (${between(700, 2200)}ms)`);
  E(1700, 'info', 'step', '▶ Enviar contatos ao CRM');
  const semFone = between(0, Math.floor(total * 0.08));
  const falhas = kind === 'ok' ? 0 : kind === 'partial' ? between(3, 40) : Math.floor(total * 0.9);
  const enviados = total - semFone;
  const ok = enviados - falhas;
  const itens = Math.min(enviados + semFone, 60); // amostra de itens guardados na demo
  for (let i = 0; i < itens; i++) {
    const failed = i < Math.min(falhas, 25);
    const skipped = !failed && i >= Math.min(falhas, 25) + Math.min(ok, 30);
    runs.addItem({ runId: id, ts: at + 2000 + i * 40, key: String(1000 + i), status: failed ? 'failed' : skipped ? 'skipped' : 'ok', label: nome(), detail: failed || !skipped ? fone() : undefined, error: failed ? (kind === 'failed' ? 'HTTP 500 CRM fora do ar' : pick(ERROS_ITEM)) : skipped ? 'Descartado: paciente sem telefone' : undefined });
    if (failed && i < 6) E(2000 + i * 40, 'error', 'http', 'POST api.crm.exemplo/core/v1/contact → ' + (kind === 'failed' ? '500' : '400') + ' (88ms)', { method: 'POST', status: kind === 'failed' ? 500 : 400, ms: 88, attempt: 1, response: kind === 'failed' ? '{"error":"CRM fora do ar"}' : '{"msg":"telefone inválido para o CRM"}', request: JSON.stringify({ name: nome(), phoneNumber: fone(), tagNames: ['Paciente'] }) });
  }
  const dur = Math.round(enviados * 2000 + between(2000, 9000));
  E(dur, 'info', 'step', `✔ Enviar contatos ao CRM (${dur - 1700}ms)`);
  const summary = { prontuario: c.sys, dryRun: false, fetched: total, skipped: { sem_telefone: semFone }, duplicates: between(0, 6), toSync: enviados, synced: ok, failed: falhas, fetchFailures: [], errorSamples: [], aborted: false, batches: [{ label: 'offset=0', records: total }], fieldsSeen: ['patient_id', 'nome', 'celular', 'sexo_id', 'nascimento'], warnings: [], status: kind, durationMs: dur };
  E(dur + 100, 'info', 'log', 'Sincronização finalizada', summary);
  runs.finish(id, { status: kind === 'ok' ? 'ok' : 'partial', summary, itemsOk: ok, itemsFailed: falhas, itemsSkipped: semFone, now: at + dur + 200 });
}

for (let d = 29; d >= 0; d--) {
  const base = now - d * DAY;
  const dayStart = base - (base % DAY) + 3 * 3600_000; // ~00:00 em São Paulo
  for (const c of clinicas) {
    const r = rnd();
    const kind = r < 0.78 ? 'ok' : r < 0.9 ? 'partial' : r < 0.97 ? 'failed' : 'ignored';
    const at = dayStart + between(5, 8) * 3600_000 + between(0, 59) * 60_000;
    if (at > now - 600_000) continue;
    if (kind === 'ignored') {
      const id = crypto.randomUUID();
      runs.create({ id, automationId: 'sincronizar-pacientes', automationVersion: '2.0.0', instanceId: `sync-${c.id}`, scope: `clinica-${c.id}`, trigger: 'schedule', status: 'ignored', now: at });
      runs.addEvent({ runId: id, ts: at, level: 'warn', kind: 'system', message: 'Disparo agendado pulado: a execução anterior ainda está em andamento' });
      runs.finish(id, { status: 'ignored', summary: { motivo: 'execução anterior em andamento' }, itemsOk: 0, itemsFailed: 0, itemsSkipped: 0, now: at });
    } else seedSync(c, at, kind);
  }
  // confirmações de consulta (várias por dia)
  for (const c of clinicas.filter((x) => x.id !== 'vida')) {
    for (let k = 0; k < between(2, 4); k++) {
      const at = dayStart + (8 + k * 3) * 3600_000 + between(0, 29) * 60_000;
      if (at > now - 600_000) continue;
      const id = crypto.randomUUID();
      const bad = rnd() < 0.07;
      const n = between(4, 30);
      runs.create({ id, automationId: 'confirmacao-consulta', automationVersion: '1.3.0', instanceId: `confirma-${c.id}`, scope: `clinica-${c.id}`, trigger: 'schedule', now: at });
      runs.setRunning(id, at + 500);
      runs.addEvent({ runId: id, ts: at + 600, level: bad ? 'error' : 'info', kind: 'log', message: bad ? 'Falha ao enviar mensagens: CRM recusou o token' : `${n} consultas encontradas para confirmar` });
      runs.finish(id, { status: bad ? 'failed' : 'ok', error: bad ? 'CRM recusou o token' : undefined, summary: { consultas: n }, itemsOk: bad ? 0 : n, itemsFailed: 0, itemsSkipped: 0, now: at + 4000 });
    }
  }
  // mídia → prontuário: muitos webhooks pequenos, a maioria "ignorada" (não é paciente / sem mídia)
  for (let k = 0; k < between(8, 20); k++) {
    const at = dayStart + between(8, 20) * 3600_000 + between(0, 3599) * 1000;
    if (at > now - 600_000) continue;
    const id = crypto.randomUUID();
    const r = rnd();
    const st = r < 0.55 ? 'ignored' : r < 0.93 ? 'ok' : 'failed';
    runs.create({ id, automationId: 'midia-prontuario', automationVersion: '0.9.2', instanceId: 'midia-dorta', scope: 'clinica-dorta', trigger: 'inbox', now: at });
    runs.setRunning(id, at + 100);
    runs.addEvent({ runId: id, ts: at + 150, level: st === 'failed' ? 'error' : 'info', kind: 'log', message: st === 'ignored' ? 'Contato não é paciente: nada a fazer' : st === 'ok' ? 'Imagem anexada ao prontuário' : 'Prontuário recusou o arquivo: HTTP 413 arquivo grande demais' });
    runs.finish(id, { status: st, error: st === 'failed' ? 'Prontuário recusou o arquivo: HTTP 413 arquivo grande demais' : undefined, summary: st === 'ignored' ? { motivo: 'não é paciente' } : {}, itemsOk: st === 'ok' ? 1 : 0, itemsFailed: st === 'failed' ? 1 : 0, itemsSkipped: 0, now: at + 900 });
    inbox.enqueue({ instanceId: 'midia-dorta', idempotencyKey: `msg-${d}-${k}`, payload: { messageId: `msg-${d}-${k}`, de: fone(), tipo: pick(['image', 'audio', 'text', 'document']) }, status: st === 'failed' ? 'failed' : st === 'ignored' ? 'ignored' : 'done', reason: st === 'failed' ? 'Falhou após 3 tentativa(s): HTTP 413' : st === 'ignored' ? 'não é paciente' : undefined, now: at });
  }
}
// ping a cada 15 min nas últimas horas (alguns erros)
for (let k = 1; k <= 14; k++) {
  const at = now - k * 15 * 60_000;
  const id = crypto.randomUUID();
  const bad = k === 5;
  runs.create({ id, automationId: 'ping-http', automationVersion: '1.0.0', instanceId: 'ping-site', trigger: 'schedule', now: at });
  runs.setRunning(id, at + 50);
  runs.addEvent({ runId: id, ts: at + 90, level: bad ? 'error' : 'info', kind: 'http', message: `GET exemplo.test/saude → ${bad ? 503 : 200} (${between(30, 90)}ms)`, data: { status: bad ? 503 : 200 } });
  runs.addItem({ runId: id, ts: at + 100, key: 'https://exemplo.test/saude', status: bad ? 'failed' : 'ok', label: 'https://exemplo.test/saude', detail: `status ${bad ? 503 : 200}`, error: bad ? 'esperado 200' : undefined });
  runs.finish(id, { status: bad ? 'partial' : 'ok', summary: { url: 'https://exemplo.test/saude', status: bad ? 503 : 200 }, itemsOk: bad ? 0 : 1, itemsFailed: bad ? 1 : 0, itemsSkipped: 0, now: at + 120 });
}
// webhooks pendentes/ignorados recentes
inbox.enqueue({ instanceId: 'midia-aurora', idempotencyKey: 'agora-1', payload: { messageId: 'agora-1', de: fone(), tipo: 'image' }, status: 'ignored', reason: 'Instância desligada' });

// uma execução REAL, longa, para ver o andamento ao vivo
platform.engine.start({ automationId: 'sincronizacao-longa-demo', trigger: 'manual' });

const server = createApp({ platform, webhookSecret: '' });
const port = Number(process.env.PORT ?? 3100);
server.listen(port, () => console.log(`\nDemonstração no ar: http://localhost:${port}\n  usuário: demo   senha: demo-senha-123\n`));
process.on('SIGINT', async () => { server.close(); await platform.stop(); process.exit(0); });
process.on('SIGTERM', async () => { server.close(); await platform.stop(); process.exit(0); });
