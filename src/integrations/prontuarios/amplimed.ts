import { stableId } from '../../util/ids.js';
import { birthdayOf, digitsOnly, formatPersonName, minusDays, str, toBrDate, todayIn } from '../../util/normalize.js';
import type { Adapter, FetchContext, NormalizeResult, RawBatch } from '../../types.js';

/**
 * Amplimed — GET /pacientes/integration/pattient (o "pattient" é assim mesmo na API deles)
 *  - NÃO pagina por página/offset: filtra por JANELA de datas de atualização
 *    (dataAtualizacaoInicial / dataAtualizacaoFinal, yyyy-MM-dd) e a API aceita janelas curtas.
 *  - O workflow varre 51 janelas de 89 dias para trás a partir de hoje (~12,4 anos).
 *    Janela k = [hoje - 89k, hoje - 89(k-1)]; as pontas se tocam, então o mesmo paciente pode
 *    vir em duas janelas -> a deduplicação é obrigatória.
 *  - Quem não teve atualização nesses ~12 anos nunca é importado (limitação herdada do workflow).
 *  - Falha em uma janela não derruba as demais (como no workflow), mas é registrada no relatório.
 *  - Auth: header x-authorization (valor completo, ex.: "Basic ...") + header identifier, que cada conta
 *    informa no painel (amplimed_identifier); sem ele vale o do workflow antigo, "integracao-conex".
 */
export const AMPLIMED_WINDOW_DAYS = 89;
export const AMPLIMED_WINDOWS = 51;
const TIMEZONE = 'America/Sao_Paulo';

export const AMPLIMED_DEFAULT_IDENTIFIER = 'integracao-conex';

export function amplimedAdapter(baseUrl: string, now: () => Date = () => new Date(), identifier: string = AMPLIMED_DEFAULT_IDENTIFIER): Adapter {
  return {
    id: 'amplimed',
    label: 'Amplimed',
    crmOptions: { upsertFields: ['Name', 'PhoneNumber', 'Metadata'], getIfExists: true },

    async *fetchBatches(ctx: FetchContext): AsyncGenerator<RawBatch> {
      const today = todayIn(TIMEZONE, now());
      for (let k = 1; k <= AMPLIMED_WINDOWS; k++) {
        const inicial = minusDays(today, k * AMPLIMED_WINDOW_DAYS);
        const final = minusDays(today, (k - 1) * AMPLIMED_WINDOW_DAYS);
        const label = `${inicial}..${final}`;

        let records: unknown[];
        try {
          const res = await ctx.http.request({
            url: `${baseUrl}/pacientes/integration/pattient`,
            query: { dataAtualizacaoInicial: inicial, dataAtualizacaoFinal: final },
            headers: { identifier, 'x-authorization': ctx.token },
            timeoutMs: 120_000,
            signal: ctx.signal,
          });
          if (res.json === null) records = [];
          else if (Array.isArray(res.json)) records = res.json;
          else throw new Error('Amplimed: resposta não é uma lista de pacientes');
        } catch (e) {
          if (ctx.signal?.aborted) throw e;
          ctx.onPartialFailure(label, e);
          continue;
        }
        yield { label, records };
      }
    },

    normalize(raw: unknown): NormalizeResult {
      const p = (raw ?? {}) as Record<string, unknown>;
      // No Amplimed o campo `nomeSocial` carrega o nome ("SOBRENOME, NOME" ou "NOME SOBRENOME")
      const name = formatPersonName(p.nomeSocial);
      if (!name) return { skip: 'sem_nome' };
      // O telefone segue como o Amplimed entrega (o workflow não limpava); só exigimos que tenha dígitos
      const phoneNumber = str(p.celular);
      if (!digitsOnly(phoneNumber)) return { skip: 'sem_telefone' };

      const cpf = str(p.cpf);
      const nascimento = toBrDate(p.dataNascimento);
      // A resposta usada pelo workflow não traz id do paciente: identificamos por CPF (ou nome+telefone)
      const key = digitsOnly(cpf) || `${name.toLowerCase()}|${digitsOnly(phoneNumber)}`;
      return {
        contact: {
          sourceId: stableId(key), // hash: não loga CPF/nome
          name,
          phoneNumber,
          metadata: { CPF: cpf, 'data-de-nascimento': nascimento, aniversario: birthdayOf(nascimento) },
        },
      };
    },

    dedupeKey: (c) => c.sourceId,
  };
}
