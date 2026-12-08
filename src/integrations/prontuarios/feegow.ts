import { birthdayOf, digitsOnly, str, toBrDate } from '../../util/normalize.js';
import type { Adapter, Contact, FetchContext, NormalizeResult, RawBatch } from '../../types.js';

/**
 * Feegow — GET /v1/api/patient/list
 *  - Paginação por OFFSET (em registros, não em páginas) com `limit` máximo de 5000.
 *  - A primeira chamada vai sem `offset`; as seguintes com offset=5000, 10000, ...
 *  - Resposta: { content: [...] }. Página com menos de 5000 registros = última.
 *  - Header de auth: X-Access-Token (o token costuma vir com espaço/tab nas pontas -> trim).
 */
export const FEEGOW_PAGE_SIZE = 5000;
const MAX_PAGES = 200; // trava de segurança contra loop infinito (1 milhão de pacientes)

const SEXO: Record<number, string> = { 0: 'Não Informado', 1: 'Masculino', 2: 'Feminino', 3: 'Indefinido' };

export function feegowAdapter(baseUrl: string): Adapter {
  return {
    id: 'feegow',
    label: 'Feegow',
    // Mesmas opções do nó ativo do workflow (HTTP Request3)
    crmOptions: { upsertFields: ['PhoneNumber', 'Name', 'Tags', 'Metadata'], getIfExists: false },

    async *fetchBatches(ctx: FetchContext): AsyncGenerator<RawBatch> {
      const limit = Math.min(FEEGOW_PAGE_SIZE, ctx.pageSize ?? FEEGOW_PAGE_SIZE);
      let previousFirstId: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const offset = page * limit;
        const res = await ctx.http.request({
          url: `${baseUrl}/v1/api/patient/list`,
          query: offset === 0 ? { limit } : { limit, offset },
          headers: { 'X-Access-Token': ctx.token },
          timeoutMs: 180_000, // páginas de 5000 pacientes são pesadas
          signal: ctx.signal,
        });
        const body = res.json as { success?: boolean; message?: string; content?: unknown } | null;
        if (!body || typeof body !== 'object') throw new Error('Feegow: resposta vazia ou inválida');
        if (body.success === false) throw new Error(`Feegow recusou a requisição: ${str(body.message) || 'sem mensagem'}`);
        if (!Array.isArray(body.content)) throw new Error('Feegow: resposta sem o campo "content"');

        const records = body.content as unknown[];
        const firstId = str((records[0] as Record<string, unknown> | undefined)?.patient_id);
        if (page > 0 && firstId && firstId === previousFirstId) {
          ctx.log.warn('Feegow ignorou o offset (página repetida); encerrando paginação', { offset });
          return;
        }
        previousFirstId = firstId;

        yield { label: `offset=${offset}`, records };
        if (records.length < limit) return;
      }
      ctx.log.warn('Feegow: limite de páginas atingido; pode haver pacientes não importados', { maxPages: MAX_PAGES });
    },

    normalize(raw: unknown): NormalizeResult {
      const p = (raw ?? {}) as Record<string, unknown>;
      const id = str(p.patient_id);
      if (!id) return { skip: 'sem_id' };
      const name = str(p.nome);
      if (!name) return { skip: 'sem_nome' };
      const phoneNumber = digitsOnly(p.celular);
      if (!phoneNumber) return { skip: 'sem_telefone' };

      const nascimento = toBrDate(p.nascimento);
      const contact: Contact = {
        sourceId: id,
        name,
        phoneNumber,
        metadata: {
          sexo: SEXO[Number(p.sexo_id)] ?? 'Não Informado',
          data_nascimento: nascimento,
          aniversario: birthdayOf(nascimento),
          patient_id: id,
        },
      };
      return { contact };
    },

    // O workflow deduplicava por nome+email, o que descartava homônimos sem e-mail. Aqui é pelo id.
    dedupeKey: (c) => c.sourceId,
  };
}
