import { getAdapter, isProntuarioId, PRONTUARIO_IDS } from './adapters/index.js';
import { config } from './config.js';
import { InfiniteCrmClient } from './crm.js';
import { RetryingHttpClient } from './http.js';
import { createLogger } from './logger.js';
import { runSync } from './sync.js';

/**
 * Uso:
 *   API_TOKEN=... CRM_API_TOKEN=... npm run sync -- --prontuario=feegow --dry-run
 *   API_TOKEN=... CRM_API_TOKEN=... npm run sync -- --prontuario=feegow --max-contacts=5
 * Tokens vão por variável de ambiente (argumentos ficam no histórico do shell e no `ps`).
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
const apiToken = (process.env.API_TOKEN ?? '').trim();
const crmToken = (process.env.CRM_API_TOKEN ?? '').trim();
if (!apiToken || (!dryRun && !crmToken)) {
  console.error('Defina API_TOKEN (e CRM_API_TOKEN, exceto com --dry-run) no ambiente.');
  process.exit(2);
}

const http = new RetryingHttpClient({ maxRetries: config.http.maxRetries, baseMs: config.http.retryBaseMs, maxMs: config.http.retryMaxMs });
const ac = new AbortController();
process.on('SIGINT', () => ac.abort());

const report = await runSync({
  adapter: getAdapter(prontuario),
  token: apiToken,
  http,
  crm: dryRun ? undefined : new InfiniteCrmClient({ baseUrl: config.crmBaseUrl, token: crmToken, http }),
  log: createLogger({ cli: true, prontuario }),
  dryRun,
  maxContacts: args['max-contacts'] ? Number(args['max-contacts']) : undefined,
  delayMs: config.crmDelayMs,
  signal: ac.signal,
});
console.log(JSON.stringify(report, null, 2));
process.exit(report.status === 'ok' ? 0 : 1);
