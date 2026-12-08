import { createHash } from 'node:crypto';

/**
 * Conexão com o Supabase do PAINEL DE AUTOMAÇÕES (tabelas automations, prontuarios, user_configs).
 *
 * O painel é a fonte da verdade: quais automações existem, qual prontuário e quais tokens cada conta usa,
 * quais automações ela ativou e com quais variáveis. O hub NÃO guarda nada disso: a cada execução lê a
 * configuração da conta pela função `hub_conta_config` (veja painel/supabase/migrations), que só a
 * service key pode chamar e que devolve os tokens já abertos do Vault.
 */

/** Configuração de uma conta (clínica), como o painel guarda. */
export interface ContaConfig {
  contaId: string;
  /** prontuario_type normalizado: minúsculo, sem acento nem espaço (ex.: "AsaSaúde" → "asasaude"). */
  prontuario: string | null;
  apiToken: string | null;
  crmToken: string | null;
  amplimedIdentifier: string | null;
  /** Ids (uuid) das automações do painel que a conta ativou. */
  activeAutomations: string[];
  /** Variáveis que a conta preencheu para a automação pedida (automation_variables[automation_id]). */
  variables: Record<string, string>;
  /** A automação do painel pedida (tabela automations), se o id foi informado e existe. */
  automation: { id: string; name: string } | null;
}

export interface PainelUser {
  id: string;
  email: string | null;
}

/** O que o motor precisa para ler a configuração de uma conta (fácil de simular nos testes). */
export interface ContaSource {
  getConta(contaId: string, automationId?: string, signal?: AbortSignal): Promise<ContaConfig | null>;
}

/** O que a API precisa para autenticar quem usa o painel. */
export interface UserVerifier {
  verifyUser(accessToken: string): Promise<PainelUser | null>;
}

export class PainelError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'PainelError';
  }
}

/** "AsaSaúde" → "asasaude", "All4Clinic" → "all4clinic". O painel salva `prontuarios.name` em minúsculas. */
export function normalizeProntuario(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return s || null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/** Converte o JSON da função hub_conta_config no formato do hub. */
export function parseContaConfig(raw: unknown, contaId: string): ContaConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const vars: Record<string, string> = {};
  if (r.variables && typeof r.variables === 'object' && !Array.isArray(r.variables)) {
    for (const [k, v] of Object.entries(r.variables as Record<string, unknown>)) if (v !== null && v !== undefined && v !== '') vars[k] = String(v);
  }
  const auto = r.automation && typeof r.automation === 'object' ? (r.automation as Record<string, unknown>) : null;
  return {
    contaId: str(r.conta_id) ?? contaId,
    prontuario: normalizeProntuario(r.prontuario_type),
    apiToken: str(r.api_token),
    crmToken: str(r.crm_api_token),
    amplimedIdentifier: str(r.amplimed_identifier),
    activeAutomations: Array.isArray(r.active_automations) ? r.active_automations.filter((x): x is string => typeof x === 'string') : [],
    variables: vars,
    automation: auto && str(auto.id) ? { id: str(auto.id)!, name: str(auto.name) ?? '' } : null,
  };
}

export interface PainelClientOptions {
  url: string;
  serviceKey: string;
  /** Para testes. */
  fetch?: typeof fetch;
  /** Quanto tempo um login verificado fica em cache (ms). */
  userCacheMs?: number;
}

export class PainelClient implements ContaSource, UserVerifier {
  private readonly base: string;
  private readonly f: typeof fetch;
  private readonly users = new Map<string, { user: PainelUser | null; until: number }>();

  constructor(private readonly o: PainelClientOptions) {
    this.base = o.url.replace(/\/+$/, '');
    this.f = o.fetch ?? fetch;
  }

  private headers(bearer = this.o.serviceKey): Record<string, string> {
    return { apikey: this.o.serviceKey, authorization: `Bearer ${bearer}`, 'content-type': 'application/json' };
  }

  /** Lê a configuração da conta. Tenta de novo em erro de rede/5xx. `null` = conta sem configuração. */
  async getConta(contaId: string, automationId?: string, signal?: AbortSignal): Promise<ContaConfig | null> {
    let last: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await this.f(`${this.base}/rest/v1/rpc/hub_conta_config`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ p_conta_id: contaId, p_automation_id: automationId ?? null }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        });
        if (res.status === 404) throw new PainelError('A função hub_conta_config não existe no Supabase do painel: aplique a migração de painel/supabase/migrations', 404);
        if (res.status === 401 || res.status === 403) throw new PainelError(`Supabase do painel recusou a chave (HTTP ${res.status}): confira PAINEL_SUPABASE_SERVICE_KEY`, res.status);
        if (!res.ok) throw new PainelError(`Supabase do painel respondeu HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status);
        return parseContaConfig(await res.json(), contaId);
      } catch (e) {
        last = e;
        if (signal?.aborted) throw e;
        if (e instanceof PainelError && e.status !== undefined && e.status < 500) throw e;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
    throw last instanceof Error ? last : new PainelError(String(last));
  }

  /** Confere um access token do Supabase Auth (login do painel). Guarda o resultado por 1 minuto. */
  async verifyUser(accessToken: string): Promise<PainelUser | null> {
    if (!accessToken) return null;
    const key = createHash('sha256').update(accessToken).digest('hex');
    const now = Date.now();
    const hit = this.users.get(key);
    if (hit && hit.until > now) return hit.user;
    let user: PainelUser | null = null;
    const res = await this.f(`${this.base}/auth/v1/user`, { headers: this.headers(accessToken), signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const j = (await res.json()) as { id?: string; email?: string };
      if (j.id) user = { id: j.id, email: j.email ?? null };
    } else if (res.status >= 500) {
      throw new PainelError(`Supabase Auth indisponível (HTTP ${res.status})`, res.status);
    }
    if (this.users.size > 1000) this.users.clear();
    this.users.set(key, { user, until: now + (this.o.userCacheMs ?? 60_000) });
    return user;
  }
}
