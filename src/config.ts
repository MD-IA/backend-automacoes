const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
};
const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
const hostOf = (u: string) => {
  try {
    return new URL(u).hostname;
  } catch {
    return '';
  }
};

const crmBaseUrl = process.env.CRM_BASE_URL ?? 'https://api.crm.infinitegear.app';

/**
 * Chave do Supabase do Painel. Só é usada para LER o nome da empresa: uma chave anônima/publicável com RLS basta.
 * SUPABASE_KEY tem precedência; SUPABASE_SERVICE_KEY continua aceita por compatibilidade.
 */
const supabaseKey = process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_KEY || '';

/** true se a chave for um JWT com role=service_role (acesso total ao banco do Painel). */
export function isServiceRoleKey(key: string): boolean {
  const part = key.split('.')[1];
  if (!part) return false;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))?.role === 'service_role';
  } catch {
    return false;
  }
}

export const config = {
  /** Pasta do banco SQLite (volume Docker em /data). */
  dataDir: process.env.DATA_DIR ?? './data',
  /** Chave mestra que criptografa as Conexões (credenciais). Gere com: openssl rand -hex 32 */
  appSecretKey: process.env.APP_SECRET_KEY ?? '',
  /** Chaves antigas (separadas por vírgula), aceitas só para LER durante a rotação (ctl key:rotate). */
  appSecretKeyPrevious: list(process.env.APP_SECRET_KEY_PREVIOUS),
  retentionDays: num(process.env.RETENTION_DAYS, 30),
  /** Retenção do registro de auditoria (quem fez o quê na interface). */
  auditRetentionDays: num(process.env.AUDIT_RETENTION_DAYS, 365),
  /** Fuso usado para agrupar por dia na interface. */
  appTimezone: process.env.APP_TIMEZONE ?? 'America/Sao_Paulo',
  maxConcurrentRuns: num(process.env.MAX_CONCURRENT_RUNS, 8),
  port: num(process.env.PORT, 3000),
  webhookSecret: process.env.WEBHOOK_SECRET ?? '',
  /**
   * Proxies cuja X-Forwarded-For é confiável (para descobrir o IP real do cliente).
   * Aceita IPs, faixas CIDR e os atalhos `loopback` e `private`. Padrão: loopback,private (Caddy/nginx no mesmo host ou rede Docker).
   */
  trustedProxies: process.env.TRUSTED_PROXIES !== undefined ? list(process.env.TRUSTED_PROXIES) : ['loopback', 'private'],
  crmBaseUrl,
  /** Intervalo MÍNIMO entre envios ao CRM. O ritmo diminui sozinho se o CRM responder 429/5xx. */
  crmDelayMs: num(process.env.CRM_DELAY_MS, 500),
  /** Falhas seguidas no envio ao CRM que interrompem a execução (CRM fora do ar). */
  crmMaxConsecutiveFailures: num(process.env.CRM_MAX_CONSECUTIVE_FAILURES, 25),
  /** Hosts aceitos como URL do CRM nas Conexões (evita mandar o token do CRM para outro servidor). `*.dominio` vale para subdomínios. */
  crmAllowedHosts: process.env.CRM_ALLOWED_HOSTS !== undefined ? list(process.env.CRM_ALLOWED_HOSTS) : [hostOf(crmBaseUrl)].filter(Boolean),
  /** Endereço público da interface (ex.: https://automacoes.suaempresa.com.br): os alertas trazem link direto. */
  publicUrl: process.env.PUBLIC_URL ?? '',
  /** Webhook (Slack, Discord, Google Chat, Teams...) que recebe os alertas. Vazio = sem alertas. */
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL ?? '',
  /** URL chamada a cada minuto enquanto o servidor está saudável (healthchecks.io, Uptime Kuma...). */
  healthcheckPingUrl: process.env.HEALTHCHECK_PING_URL ?? '',
  http: {
    maxRetries: num(process.env.HTTP_MAX_RETRIES, 6),
    retryBaseMs: num(process.env.HTTP_RETRY_BASE_MS, 2000),
    retryMaxMs: num(process.env.HTTP_RETRY_MAX_MS, 300_000),
  },
  feegowBaseUrl: process.env.FEEGOW_BASE_URL ?? 'https://api.feegow.com',
  amplimedBaseUrl: process.env.AMPLIMED_BASE_URL ?? 'https://integracoes.amplimed.com.br',
  all4clinicBaseUrl: process.env.ALL4CLINIC_BASE_URL ?? 'https://api.all4clinic.com.br',
  asasaudeBaseUrl: process.env.ASASAUDE_BASE_URL ?? 'https://sistema.asasaude.app.br/api',
  // Período dos agendamentos da AsaSaúde (dias). Veja README para descobrir se a API devolve agendamentos passados.
  asasaudeLookbackDays: num(process.env.ASASAUDE_LOOKBACK_DAYS, 0),
  asasaudeLookaheadDays: num(process.env.ASASAUDE_LOOKAHEAD_DAYS, 119),
  supabaseUrl: process.env.SUPABASE_URL ?? '',
  supabaseKey,
};
