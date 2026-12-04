import { stableId } from '../util/ids.js';
import { digitsOnly, plusDays, str, todayIn, validCpf } from '../util/normalize.js';
import type { Adapter, FetchContext, NormalizeResult, RawBatch } from '../types.js';

/**
 * AsaSaúde — API de AGENDAMENTO (não existe rota "listar todos os pacientes").
 *
 * Só dá para descobrir pacientes pelos agendamentos. Usamos `POST /api-proximos-agendamento`
 * (feita para listar agendamentos em lote), que devolve por agendamento: id, paciente (nome),
 * telefone1, cpf, data, profissional... NÃO traz nascimento, sexo nem id do paciente.
 *
 *  - Paginação: não há (nada documentado). Por isso varremos JANELAS DE DATAS curtas (7 dias) à frente,
 *    e o relatório mostra quantos registros vieram em cada janela — se alguma vier com um número
 *    redondo suspeito (100, 500…), a API pode estar truncando; reduza WINDOW_DAYS.
 *  - Limitação importante: a rota só retorna agendamentos que AINDA NÃO tiveram o disparo de
 *    confirmação por WhatsApp. Paciente cujos agendamentos já foram disparados não aparece aqui.
 *  - NUNCA chamamos `api-agendamento-disparados`: ela MARCA agendamentos como já disparados e
 *    interferiria no fluxo de confirmação da clínica. Esta integração é somente leitura.
 *  - É um POST com os parâmetros na query string (sem corpo), de leitura: retry em 5xx é seguro.
 *  - Auth: header `Authorization` com o token como está (base64 de "<id da instituição>:<hash>").
 *  - Janelas independentes: falha em uma é registrada e as demais seguem (como no Amplimed).
 */
export const ASASAUDE_WINDOW_DAYS = 7;
export const ASASAUDE_WINDOWS_AHEAD = 17; // ~119 dias à frente (a doc de exemplo usa ~16 semanas)
const TIMEZONE = 'America/Sao_Paulo';

export function asasaudeAdapter(baseUrl: string, now: () => Date = () => new Date()): Adapter {
  return {
    id: 'asasaude',
    label: 'AsaSaúde',
    crmOptions: { upsertFields: ['PhoneNumber', 'Name', 'Tags', 'Metadata'], getIfExists: false },

    async *fetchBatches(ctx: FetchContext): AsyncGenerator<RawBatch> {
      const today = todayIn(TIMEZONE, now());
      for (let k = 0; k < ASASAUDE_WINDOWS_AHEAD; k++) {
        const inicio = plusDays(today, k * ASASAUDE_WINDOW_DAYS);
        const fim = plusDays(inicio, ASASAUDE_WINDOW_DAYS - 1);
        const label = `${inicio}..${fim}`;

        let records: unknown[];
        try {
          const res = await ctx.http.request({
            method: 'POST',
            url: `${baseUrl}/api-proximos-agendamento`,
            query: { data_inicio: inicio, data_fim: fim, envio_final_semana: 0 },
            headers: { Authorization: ctx.token },
            timeoutMs: 120_000,
            signal: ctx.signal,
          });
          const body = res.json as { agendamentos?: unknown; message?: unknown } | null;
          if (body === null) records = [];
          else if (Array.isArray(body.agendamentos)) records = body.agendamentos;
          else throw new Error(`AsaSaúde: resposta sem "agendamentos"${typeof body === 'object' ? ` (campos: ${Object.keys(body).join(', ')})` : ''}`);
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
      const name = str(p.paciente);
      if (!name) return { skip: 'sem_nome' };
      const phoneNumber = digitsOnly(p.telefone1) || digitsOnly(p.telefone);
      if (!phoneNumber) return { skip: 'sem_telefone' };

      // CPF só vale se for plausível: a própria doc mostra "99999999999" em pacientes diferentes.
      const cpf = validCpf(p.cpf);
      const key = cpf ? `cpf:${cpf}` : `${name.toLowerCase()}|${phoneNumber}`;
      return {
        contact: {
          sourceId: stableId(key), // hash: não loga CPF/nome
          name,
          phoneNumber,
          metadata: { CPF: cpf },
        },
      };
    },

    // Mesmo paciente aparece em vários agendamentos/janelas: CPF válido, ou nome+telefone
    dedupeKey: (c) => c.sourceId,
  };
}
