import type { Contact, CrmOptions, HttpClient } from './types.js';

export interface CrmClientOptions {
  baseUrl: string;
  token: string;
  http: HttpClient;
  tagName?: string;
}

/**
 * InfiniteCRM: POST /core/v1/contact com upsert.
 * A API identifica o contato pelo que estiver em `upsertFields`; a tag é inserida só se ainda não existir.
 */
export class InfiniteCrmClient {
  constructor(private readonly o: CrmClientOptions) {}

  buildPayload(contact: Contact, options: CrmOptions) {
    return {
      name: contact.name,
      phoneNumber: contact.phoneNumber,
      tagNames: [this.o.tagName ?? 'Paciente'],
      metadata: contact.metadata,
      options: {
        upsert: true,
        upsertFields: options.upsertFields,
        upsertTagOperation: 'INSERTIFNOTEXISTS',
        getIfExists: options.getIfExists,
      },
    };
  }

  async upsert(contact: Contact, options: CrmOptions, signal?: AbortSignal): Promise<void> {
    await this.o.http.request({
      method: 'POST',
      url: `${this.o.baseUrl}/core/v1/contact`,
      headers: { authorization: this.o.token },
      body: this.buildPayload(contact, options),
      timeoutMs: 30_000,
      signal,
    });
  }
}
