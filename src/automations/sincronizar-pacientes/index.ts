import { z } from 'zod';
import { config as appConfig } from '../../config.js';
import { lookupCompanyName } from '../../integrations/empresas.js';
import { InfiniteCrmClient } from '../../integrations/infinitecrm.js';
import { getAdapter, isProntuarioId, PRONTUARIO_IDS } from '../../integrations/prontuarios/index.js';
import { defineAutomation, ValidationError, type WebhookRoute } from '../../platform/automation.js';
import type { Logger, ProntuarioId } from '../../types.js';
import { runSync, SKIP_TEXT } from './pipeline.js';

/**
 * O que o painel manda (execute-webhook ou o cron). Prontuário e tokens NÃO vêm no corpo: são lidos da
 * configuração da conta no Supabase do painel. Se um corpo antigo trouxer api_token/crm_api_token, eles
 * são descartados (e censurados).
 */
const Input = z.object({
  conta_id: z.string().trim().min(1, 'conta_id é obrigatório'),
  /** Id (uuid) da automação no painel: confere se está ativa na conta e traz as variáveis dela. */
  automation_id: z.string().trim().min(1).optional(),
  /** Só nas rotas antigas (importacao-fgw…): o prontuário que aquele endereço espera. */
  prontuario_esperado: z.enum(PRONTUARIO_IDS as [ProntuarioId, ...ProntuarioId[]]).optional(),
  /** Teste: busca e envia só N contatos válidos (1–100). */
  sample: z.number().int().min(1).max(100).optional(),
  /** Teste: não envia nada ao CRM. */
  dry_run: z.boolean().optional(),
});

/**
 * Endereço principal: /webhook/sincronizar-pacientes (serve para todos os prontuários).
 * Os endereços antigos do n8n continuam funcionando; neles o prontuário da conta precisa ser o do endereço.
 */
function route(path: string, prontuario?: ProntuarioId): WebhookRoute {
  return {
    path,
    map(body) {
      const declared = body.prontuario_type;
      if (prontuario && typeof declared === 'string' && declared.trim() && declared.toLowerCase() !== prontuario) {
        throw new ValidationError(`prontuario_type "${declared}" não corresponde ao endereço chamado (${prontuario})`);
      }
      return { ...body, prontuario_esperado: prontuario };
    },
  };
}

export default defineAutomation({
  id: 'sincronizar-pacientes',
  name: 'Sincronizar pacientes → CRM',
  description: 'Busca os pacientes no prontuário da clínica (Feegow, Amplimed, All4Clinic, AsaSaúde) e cadastra/atualiza no InfiniteCRM com a etiqueta Paciente.',
  version: '3.0.0',
  input: Input,
  secretInputs: ['api_token', 'crm_api_token'],
  scopeOf: (i) => i.conta_id,
  // Uma sincronização por conta por vez (o painel recebe 409 se já houver uma rodando)
  concurrency: { key: ({ scope }) => scope ?? '-', onConflict: 'reject' },
  timeoutMs: 8 * 3600_000,
  webhooks: [
    route('sincronizar-pacientes'),
    route('sync'),
    route('importacao-fgw', 'feegow'),
    route('importacao-amplimed', 'amplimed'),
    route('importacao-all4clinic', 'all4clinic'),
    route('importacao-asasaude', 'asasaude'),
  ],

  async run(ctx) {
    const { input } = ctx;
    const conta = await ctx.conta(input.automation_id);

    if (input.automation_id && !conta.activeAutomations.includes(input.automation_id)) {
      ctx.log.warn('A automação está desativada para esta conta no painel: nada a fazer');
      return { status: 'ignored', summary: { motivo: 'Automação desativada para esta conta no painel' } };
    }

    const prontuario = conta.prontuario;
    if (!prontuario) throw new Error('A conta não tem prontuário escolhido no painel');
    if (!isProntuarioId(prontuario)) throw new Error(`O prontuário "${prontuario}" não é suportado por esta automação (suportados: ${PRONTUARIO_IDS.join(', ')})`);
    if (input.prontuario_esperado && input.prontuario_esperado !== prontuario) {
      throw new Error(`O endereço chamado é do prontuário ${input.prontuario_esperado}, mas a conta usa ${prontuario} no painel`);
    }
    if (!conta.apiToken) throw new Error('A conta não tem o token da API do prontuário salvo no painel');
    const dryRun = input.dry_run ?? false;
    if (!dryRun && !conta.crmToken) throw new Error('A conta não tem o token da API do CRM salvo no painel');

    const empresa = await lookupCompanyName(conta.contaId, appConfig.supabaseUrl, appConfig.supabaseServiceKey);
    if (empresa) ctx.log.info('Empresa identificada', { empresa });
    ctx.log.info(dryRun ? 'Iniciando (somente leitura: nada será enviado ao CRM)' : 'Iniciando sincronização', { prontuario, amostra: input.sample });

    // Logger do pipeline escreve na linha do tempo da execução
    const log: Logger = {
      info: (m, e) => ctx.log.info(m, e),
      warn: (m, e) => ctx.log.warn(m, e),
      error: (m, e) => ctx.log.error(m, e),
      child: () => log,
    };

    const report = await runSync({
      adapter: getAdapter(prontuario, { amplimedIdentifier: conta.amplimedIdentifier }),
      token: conta.apiToken,
      http: ctx.http, // buscas no prontuário: cada chamada é registrada
      // milhares de envios ao CRM: só as falhas entram no log HTTP (o resultado de cada paciente vai em "itens")
      crm: dryRun ? undefined : new InfiniteCrmClient({ baseUrl: appConfig.crmBaseUrl, token: conta.crmToken!, http: ctx.newHttp({ logSuccess: false }) }),
      log,
      dryRun,
      sample: input.sample,
      reveal: true,
      delayMs: appConfig.crmDelayMs,
      signal: ctx.signal,
      observer: {
        step: (name, fn) => ctx.step(name, fn),
        skipped: ({ key, label, reason }) => ctx.item(key, 'skipped', { label, error: SKIP_TEXT[reason] }),
        sent: (c, outcome) => {
          const cpf = c.metadata.CPF ?? c.metadata.cpf;
          ctx.item(c.sourceId, outcome.ok ? 'ok' : 'failed', { label: c.name, detail: `${c.phoneNumber}${cpf ? ` · CPF ${cpf}` : ''}`, error: outcome.ok ? undefined : outcome.error });
        },
        progress: (done, total) => ctx.progress(done, total, 'contatos enviados'),
      },
    });

    // 'aborted' só acontece quando o motor já está encerrando a execução (cancelar/timeout/desligar)
    return { status: report.status === 'ok' ? 'ok' : 'partial', summary: { empresa, ...(report as unknown as Record<string, unknown>) } };
  },
});
