import { getAdapter, isProntuarioId, PRONTUARIO_IDS } from './integrations/prontuarios/index.js';
import { config } from './config.js';
import { InfiniteCrmClient } from './integrations/infinitecrm.js';
import { RetryingHttpClient } from './http.js';
import { createLogger } from './logger.js';
import { runSync } from './automations/sincronizar-pacientes/pipeline.js';
import type { SyncReport } from './types.js';

/**
 * Testes sem rodar a clínica inteira (tokens por variável de ambiente, nunca por argumento):
 *
 *   API_TOKEN=... npm run sync -- --prontuario=feegow --sample=5 --dry-run
 *       busca só ~5 pacientes válidos, mostra a prévia (mascarada) e o payload do CRM. Não toca no CRM.
 *   API_TOKEN=... CRM_API_TOKEN=... npm run sync -- --prontuario=feegow --sample=5
 *       igual, mas ENVIA esses 5 ao CRM de verdade (confere tag, upsert e campos lá).
 *   API_TOKEN=... npm run sync -- --prontuario=amplimed --dry-run
 *       varre tudo (todas as páginas/janelas) sem enviar: valida contagens e paginação.
 *
 * Opções: --reveal (mostra nome/telefone/CPF sem máscara, só no seu terminal) · --json (saída completa em JSON)
 */
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  }),
);

const prontuario = args.prontuario;
if (!isProntuarioId(prontuario)) {
  console.error(`Informe --prontuario=${PRONTUARIO_IDS.join('|')}`);
  process.exit(2);
}
const dryRun = args['dry-run'] === 'true';
const sample = args.sample ? Number(args.sample) : undefined;
if (sample !== undefined && (!Number.isInteger(sample) || sample < 1)) {
  console.error('--sample precisa ser um inteiro >= 1');
  process.exit(2);
}
const apiToken = (process.env.API_TOKEN ?? '').trim();
const crmToken = (process.env.CRM_API_TOKEN ?? '').trim();
if (!apiToken || (!dryRun && !crmToken)) {
  console.error('Defina API_TOKEN (e CRM_API_TOKEN, exceto com --dry-run) no ambiente.');
  process.exit(2);
}
if (!dryRun && !sample) console.error('ATENÇÃO: sem --sample e sem --dry-run isto sincroniza a clínica INTEIRA. Ctrl+C para parar após o contato atual.');

const http = new RetryingHttpClient({ maxRetries: config.http.maxRetries, baseMs: config.http.retryBaseMs, maxMs: config.http.retryMaxMs });
const ac = new AbortController();
process.on('SIGINT', () => ac.abort());

const report = await runSync({
  adapter: getAdapter(prontuario),
  token: apiToken,
  http,
  crm: dryRun ? undefined : new InfiniteCrmClient({ baseUrl: config.crmBaseUrl, token: crmToken, http }),
  log: createLogger({ cli: true, prontuario }, true), // logs no stderr: o relatório (stdout) fica limpo
  dryRun,
  sample,
  reveal: args.reveal === 'true',
  delayMs: config.crmDelayMs,
  signal: ac.signal,
});

console.log(args.json === 'true' ? JSON.stringify(report, null, 2) : formatReport(report));
process.exit(report.status === 'ok' ? 0 : 1);

function formatReport(r: SyncReport): string {
  const L: string[] = [];
  const mode = [r.sample ? `AMOSTRA de ${r.sample}` : 'COMPLETO', r.dryRun ? 'DRY-RUN (nada enviado ao CRM)' : 'ENVIANDO AO CRM'].join(' · ');
  L.push(`\n=== ${r.prontuario} · ${mode} ===`);
  L.push(`Lotes buscados (${r.batches.length}):`);
  r.batches.slice(0, 40).forEach((b) => L.push(`  ${b.label} → ${b.records}`));
  if (r.batches.length > 40) L.push(`  … (+${r.batches.length - 40}; use --json para ver todos)`);
  L.push(`Campos do 1º registro: ${r.fieldsSeen.join(', ') || '—'}`);
  L.push(`Registros lidos: ${r.fetched} · válidos únicos: ${r.toSync} · duplicados: ${r.duplicates} · descartados: ${JSON.stringify(r.skipped)}`);
  if (r.fetchFailures.length) L.push(`Partes da busca que falharam: ${r.fetchFailures.join(', ')}`);
  if (r.stopReason) L.push(`ENVIO INTERROMPIDO: ${r.stopReason}`);
  if (r.preview) {
    L.push(`\nPrévia dos contatos${r.preview.contacts.length ? '' : ' (nenhum)'}:`);
    r.preview.contacts.forEach((c, i) => L.push(`  ${i + 1}. [${c.sourceId}] ${c.name} · ${c.phoneNumber} · ${JSON.stringify(c.metadata)}`));
    if (r.preview.crmPayload) L.push(`\nPayload que vai ao CRM (1º contato):\n${JSON.stringify(r.preview.crmPayload, null, 2)}`);
  }
  if (!r.dryRun) L.push(`\nCRM: ${r.synced} enviados · ${r.failed} falhas${r.errorSamples.length ? `\n  ${r.errorSamples.join('\n  ')}` : ''}`);
  for (const w of r.warnings) L.push(`\n⚠ ${w}`);
  L.push(`\nResultado: ${r.status.toUpperCase()} em ${(r.durationMs / 1000).toFixed(1)}s`);
  return L.join('\n');
}
