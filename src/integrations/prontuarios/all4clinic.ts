import { birthdayOf, digitsOnly, str, toBrDate } from '../../util/normalize.js';
import type { Adapter, Contact, FetchContext, NormalizeResult, RawBatch } from '../../types.js';

/**
 * All4Clinic — GET /v1/external/patients
 *  - Paginação por NÚMERO DE PÁGINA (page=1,2,...) com per_page=100.
 *  - Resposta: { data: [...] }. Página vazia = fim.
 *  - O workflow tinha um teto fixo de 50 páginas (5000 pacientes) e perdia o resto sem avisar;
 *    aqui paramos só na primeira página vazia.
 *  - Em erro, o workflow esperava (Wait sem tempo configurado) e repetia a mesma página.
 *    Aqui o RetryingHttpClient faz o backoff (respeitando Retry-After em 429).
 *  - Auth: header X-Api-Key.
 */
export const ALL4CLINIC_PER_PAGE = 100;
const MAX_PAGES = 2000; // trava de segurança (200 mil pacientes)

export function all4clinicAdapter(baseUrl: string): Adapter {
  return {
    id: 'all4clinic',
    label: 'All4Clinic',
    crmOptions: { upsertFields: ['PhoneNumber', 'Name', 'Tags', 'Metadata'], getIfExists: false },

    async *fetchBatches(ctx: FetchContext): AsyncGenerator<RawBatch> {
      const perPage = Math.min(ALL4CLINIC_PER_PAGE, ctx.pageSize ?? ALL4CLINIC_PER_PAGE);
      let previousFirstId: string | undefined;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await ctx.http.request({
          url: `${baseUrl}/v1/external/patients`,
          query: { per_page: perPage, page },
          headers: { 'X-Api-Key': ctx.token },
          timeoutMs: 60_000,
          signal: ctx.signal,
        });
        const body = res.json as { data?: unknown } | null;
        if (!body || !Array.isArray(body.data)) throw new Error('All4Clinic: resposta sem o campo "data"');

        const records = body.data as unknown[];
        if (records.length === 0) return;

        const firstId = str((records[0] as Record<string, unknown>).id);
        if (page > 1 && firstId && firstId === previousFirstId) {
          ctx.log.warn('All4Clinic ignorou o parâmetro page (página repetida); encerrando paginação', { page });
          return;
        }
        previousFirstId = firstId;

        yield { label: `page=${page}`, records };
      }
      ctx.log.warn('All4Clinic: limite de páginas atingido; pode haver pacientes não importados', { maxPages: MAX_PAGES });
    },

    normalize(raw: unknown): NormalizeResult {
      const p = (raw ?? {}) as Record<string, unknown>;
      const id = str(p.id);
      if (!id) return { skip: 'sem_id' };
      const name = str(p.full_name);
      if (!name) return { skip: 'sem_nome' };
      // Telefone principal; se não tiver, o WhatsApp
      const phoneNumber = digitsOnly(p.phone) || digitsOnly(p.whatsapp);
      if (!phoneNumber) return { skip: 'sem_telefone' };

      const gender = str(p.gender).toLowerCase();
      const sexo = gender === 'male' || gender === 'masculino' ? 'Masculino' : gender === 'female' || gender === 'feminino' ? 'Feminino' : 'Não Informado';
      const nascimento = toBrDate(p.birth_date);
      const contact: Contact = {
        sourceId: id,
        name,
        phoneNumber,
        metadata: { sexo, data_nascimento: nascimento, aniversario: birthdayOf(nascimento), patient_id: id },
      };
      return { contact };
    },

    dedupeKey: (c) => c.sourceId,
  };
}
