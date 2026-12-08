import type { FetchContext, HttpClient, HttpRequest, HttpResponse, RawBatch } from '../src/types.js';
import { silentLogger } from '../src/logger.js';

export type Handler = (req: HttpRequest, n: number) => HttpResponse | Promise<HttpResponse>;

export class FakeHttp implements HttpClient {
  calls: HttpRequest[] = [];
  constructor(private readonly handler: Handler) {}
  async request(req: HttpRequest): Promise<HttpResponse> {
    this.calls.push(req);
    return this.handler(req, this.calls.length);
  }
}

export const ok = (json: unknown): HttpResponse => ({ status: 200, json });

export function ctx(http: HttpClient, extra: Partial<FetchContext> = {}): FetchContext & { failures: string[] } {
  const failures: string[] = [];
  return { token: 'TOKEN', http, log: silentLogger, onPartialFailure: (l) => failures.push(l), failures, ...extra };
}

export async function collect(gen: AsyncGenerator<RawBatch>): Promise<RawBatch[]> {
  const out: RawBatch[] = [];
  for await (const b of gen) out.push(b);
  return out;
}

/** Gera N pacientes sintéticos do Feegow. */
export const feegowPatients = (n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => ({ patient_id: from + i, nome: `Paciente ${from + i}`, celular: '(11) 90000-0000', sexo_id: 1, nascimento: '1990-05-10' }));

import type { ContaConfig, ContaSource, PainelUser, UserVerifier } from '../src/integrations/painel.js';

/** Supabase do painel simulado: contas em memória e logins aceitos por token. */
export class FakePainel implements ContaSource, UserVerifier {
  contas = new Map<string, Partial<ContaConfig>>();
  users = new Map<string, PainelUser>([['token-bom', { id: 'u1', email: 'admin@teste.com' }]]);
  calls: Array<{ contaId: string; automationId?: string }> = [];
  fail?: Error;

  conta(contaId: string, c: Partial<ContaConfig>): this {
    this.contas.set(contaId, c);
    return this;
  }

  async getConta(contaId: string, automationId?: string): Promise<ContaConfig | null> {
    this.calls.push({ contaId, automationId });
    if (this.fail) throw this.fail;
    const c = this.contas.get(contaId);
    if (!c) return null;
    return {
      contaId,
      prontuario: null,
      apiToken: null,
      crmToken: null,
      amplimedIdentifier: null,
      activeAutomations: automationId ? [automationId] : [],
      variables: {},
      automation: automationId ? { id: automationId, name: 'Automação do painel' } : null,
      ...c,
    };
  }

  async verifyUser(token: string): Promise<PainelUser | null> {
    return this.users.get(token) ?? null;
  }
}
