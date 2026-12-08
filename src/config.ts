const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : d;
};

export const config = {
  /** Pasta do banco SQLite (volume Docker em /data). */
  dataDir: process.env.DATA_DIR ?? './data',
  retentionDays: num(process.env.RETENTION_DAYS, 30),
  /** Fuso usado para agrupar por dia na interface. */
  appTimezone: process.env.APP_TIMEZONE ?? 'America/Sao_Paulo',
  maxConcurrentRuns: num(process.env.MAX_CONCURRENT_RUNS, 8),
  port: num(process.env.PORT, 3000),
  webhookSecret: process.env.WEBHOOK_SECRET ?? '',
  crmBaseUrl: process.env.CRM_BASE_URL ?? 'https://api.crm.infinitegear.app',
  crmDelayMs: num(process.env.CRM_DELAY_MS, 2000),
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
  /**
   * Supabase do PAINEL DE AUTOMAÇÕES (obrigatório): de onde vêm a configuração e os tokens de cada conta,
   * e quem autentica o login do painel na API do hub. Use a service_role key (nunca vai para o navegador).
   */
  painelSupabaseUrl: process.env.PAINEL_SUPABASE_URL ?? '',
  painelSupabaseServiceKey: process.env.PAINEL_SUPABASE_SERVICE_KEY ?? '',
  /** Origens extras que podem chamar a API (ex.: painel hospedado em outro domínio). Separe por vírgula. */
  painelOrigins: (process.env.PAINEL_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
  /** Supabase GERAL da MD.IA (opcional): só a tabela `companies`, para mostrar o nome da clínica nos logs. */
  supabaseUrl: process.env.SUPABASE_URL ?? '',
  supabaseServiceKey: process.env.SUPABASE_SERVICE_KEY ?? '',
};
