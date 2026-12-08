import type { Contact, CrmOptions, HttpClient } from '../types.js';

export interface CrmClientOptions {
  baseUrl: string;
  token: string;
  http: HttpClient;
  tagName?: string;
  /** Recebe o status de cada tentativa (o pipeline usa para ajustar o ritmo). */
  onStatus?: (status: number | undefined) => void;
}

/**
 * Para onde o token do CRM pode ir. Sem isto, quem edita a configuração de uma Conexão poderia apontar `baseUrl`
 * para um servidor próprio e receber o token na próxima execução.
 * `allowed`: hosts exatos ou "*.dominio" (subdomínios).
 */
export function assertAllowedCrmUrl(url: string, allowed: string[]): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`URL do CRM inválida: "${url}"`);
  }
  if (u.protocol !== 'https:') throw new Error('A URL do CRM precisa ser https');
  const host = u.hostname.toLowerCase();
  const ok = allowed.some((a) => {
    const rule = a.trim().toLowerCase();
    return rule.startsWith('*.') ? host.endsWith(rule.slice(1)) && host.length > rule.length - 1 : host === rule;
  });
  if (!ok) throw new Error(`Host do CRM não permitido: ${host} (permitidos: ${allowed.join(', ')}; ajuste CRM_ALLOWED_HOSTS)`);
}

export function buildContactPayload(contact: Contact, options: CrmOptions, tagName = 'Paciente') {
  return {
    name: contact.name,
    phoneNumber: contact.phoneNumber,
    tagNames: [tagName],
    metadata: contact.metadata,
    options: {
      upsert: true,
      upsertFields: options.upsertFields,
      upsertTagOperation: 'INSERTIFNOTEXISTS',
      getIfExists: options.getIfExists,
    },
  };
}

/**
 * InfiniteCRM: POST /core/v1/contact com upsert.
 * A API identifica o contato pelo que estiver em `upsertFields`; a tag é inserida só se ainda não existir.
 */
export class InfiniteCrmClient {
  constructor(private readonly o: CrmClientOptions) {}

  buildPayload(contact: Contact, options: CrmOptions) {
    return buildContactPayload(contact, options, this.o.tagName);
  }

  async upsert(contact: Contact, options: CrmOptions, signal?: AbortSignal, onStatus?: (status: number | undefined) => void): Promise<void> {
    await this.o.http.request({
      method: 'POST',
      url: `${this.o.baseUrl}/core/v1/contact`,
      headers: { authorization: this.o.token },
      body: this.buildPayload(contact, options),
      timeoutMs: 30_000,
      signal,
      onStatus: (st) => {
        this.o.onStatus?.(st);
        onStatus?.(st);
      },
    });
  }
}
