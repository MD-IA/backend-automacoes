import { createHash } from 'node:crypto';
import { z } from 'zod';
import { config as appConfig } from '../../config.js';
import { assertAllowedCrmUrl, InfiniteCrmClient } from '../../integrations/infinitecrm.js';
import { lookupCompanyName } from '../../integrations/painel-supabase.js';
import { getAdapter, isProntuarioId, PRONTUARIO_IDS } from '../../integrations/prontuarios/index.js';
import { defineAutomation, ValidationError, type WebhookRoute } from '../../platform/automation.js';
import type { Logger, ProntuarioId } from '../../types.js';
import { runSync, SKIP_TEXT } from './pipeline.js';

const Prontuario = z.enum(PRONTUARIO_IDS as [ProntuarioId, ...ProntuarioId[]]);

const Input = z.object({
  /** Qual prontuário. Se faltar, vem da config da instância ou do sistema da Conexão. */
  prontuario: Prontuario.optional().meta({ title: 'Prontuário', description: 'Vazio = usa o da instância (ou o sistema da conexão).' }),
  /** Credenciais na entrada (jeito do Painel). Sem elas, usa as Conexões da instância. */
  api_token: z.string().trim().min(1).optional().meta({ title: 'Token do prontuário', description: 'Vazio = usa a Conexão da instância.' }),
  crm_api_token: z.string().trim().min(1).optional().meta({ title: 'Token do CRM', description: 'Vazio = usa a Conexão da instância.' }),
  conta_id: z.string().trim().min(1).optional().meta({ title: 'Id da conta (Painel)' }),
  automation_id: z.string().trim().min(1).optional().meta({ title: 'Id da automação (Painel)' }),
  /** Teste: busca e envia só N contatos válidos (1–100). */
  sample: z.number().int().min(1).max(100).optional().meta({ title: 'Amostra (teste)', description: 'Busca e envia só N pacientes (1 a 100). Vazio = clínica inteira.' }),
  /** Teste: não envia nada ao CRM. */
  dry_run: z.boolean().optional().meta({ title: 'Somente leitura', description: 'Não envia nada ao CRM; só busca e valida.' }),
  /** Reenvia todos, mesmo os que não mudaram desde o último envio. */
  full: z.boolean().optional().meta({ title: 'Reenviar todos', description: 'Ignora a memória do que já foi enviado e reenvia a clínica inteira (os enviados há mais tempo primeiro).' }),
  /** Nome da empresa, se o Painel já o enviar no corpo (evita consultar o Supabase). */
  empresa: z.string().trim().min(1).max(200).optional().meta({ title: 'Nome da empresa (Painel)' }),
});

const Config = z.object({ prontuario: Prontuario.optional() });

/**
 * Webhooks do Painel (mesmas URLs e corpo de antes). `prontuario` fixo nos caminhos antigos;
 * em /sync o prontuário vem de `prontuario_type`.
 */
function painelRoute(path: string, prontuario?: ProntuarioId): WebhookRoute {
  return {
    path,
    map(body) {
      const declared = body.prontuario_type;
      if (declared !== undefined && !isProntuarioId(declared)) throw new ValidationError(`prontuario_type inválido: use ${PRONTUARIO_IDS.join(', ')}`);
      const tipo = prontuario ?? (declared as ProntuarioId | undefined);
      if (!tipo) throw new ValidationError('prontuario_type é obrigatório');
      if (prontuario && declared && declared !== prontuario) throw new ValidationError('prontuario_type não corresponde ao webhook chamado');
      const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
      if (!str(body.api_token)) throw new ValidationError('api_token é obrigatório');
      // No dry_run nada vai ao CRM, então o token do CRM não é exigido
      if (body.dry_run !== true && !str(body.crm_api_token)) throw new ValidationError('crm_api_token é obrigatório');
      return { ...body, prontuario: tipo };
    },
  };
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

export default defineAutomation({
  id: 'sincronizar-pacientes',
  name: 'Sincronizar pacientes → CRM',
  description: 'Busca os pacientes no prontuário da clínica (Feegow, Amplimed, All4Clinic, AsaSaúde) e cadastra/atualiza no InfiniteCRM com a etiqueta Paciente.',
  version: '2.0.0',
  input: Input,
  config: Config,
  secretInputs: ['api_token', 'crm_api_token'],
  connections: {
    prontuario: { systems: [...PRONTUARIO_IDS], description: 'Credencial da API do prontuário (segredo: token)', optional: true },
    crm: { systems: ['infinitecrm'], description: 'Credencial do InfiniteCRM da clínica (segredo: token)', optional: true },
  },
  scopeOf: (i) => i.conta_id,
  // Uma sincronização por clínica+prontuário por vez (o Painel recebe 409 se já houver uma rodando)
  concurrency: {
    key: ({ input, config, scope, instanceId }) => `${input.prontuario ?? config.prontuario ?? 'auto'}:${scope ?? instanceId ?? sha(input.crm_api_token ?? input.api_token ?? '')}`,
    onConflict: 'reject',
  },
  timeoutMs: 8 * 3600_000,
  triggers: {
    schedule: true,
    webhooks: [painelRoute('importacao-fgw', 'feegow'), painelRoute('importacao-amplimed', 'amplimed'), painelRoute('importacao-all4clinic', 'all4clinic'), painelRoute('importacao-asasaude', 'asasaude'), painelRoute('sync')],
  },

  async run(ctx) {
    const { input, config } = ctx;
    const prontConn = ctx.tryConnection('prontuario');
    const prontuario = input.prontuario ?? config.prontuario ?? (prontConn && isProntuarioId(prontConn.system) ? prontConn.system : undefined);
    if (!prontuario) throw new Error('Informe o prontuário: na entrada, na config da instância ou pelo sistema da Conexão "prontuario"');

    const apiToken = input.api_token ?? prontConn?.secrets.token;
    if (!apiToken) throw new Error('Sem token do prontuário: envie api_token ou ligue uma Conexão no papel "prontuario" (segredo "token")');
    const dryRun = input.dry_run ?? false;
    let crmToken = input.crm_api_token;
    let crmBaseUrl = appConfig.crmBaseUrl;
    if (!dryRun) {
      const crmConn = ctx.tryConnection('crm');
      crmToken ??= crmConn?.secrets.token;
      if (typeof crmConn?.config.baseUrl === 'string') crmBaseUrl = crmConn.config.baseUrl;
      // O token do CRM só pode ir para um host do CRM (uma Conexão mal configurada vazaria o token)
      assertAllowedCrmUrl(crmBaseUrl, appConfig.crmAllowedHosts);
      if (!crmToken) throw new Error('Sem token do CRM: envie crm_api_token ou ligue uma Conexão no papel "crm" (segredo "token")');
    }

    const empresa = input.empresa ?? (input.conta_id ? await lookupCompanyName(input.conta_id, appConfig.supabaseUrl, appConfig.supabaseKey) : undefined);
    if (empresa) ctx.log.info('Empresa identificada', { empresa });
    ctx.log.info(dryRun ? 'Iniciando (somente leitura: nada será enviado ao CRM)' : 'Iniciando sincronização', { prontuario, amostra: input.sample, completo: input.full ?? false });

    // Memória do que já foi enviado: uma por clínica (prontuário + escopo) e por destino (CRM + token).
    // Trocar o token ou a URL do CRM começa uma memória nova, então a clínica é reenviada inteira.
    // A origem é a clínica (escopo/instância); sem nenhum dos dois, o próprio token do prontuário a identifica.
    const source = ctx.scope ? `scope:${ctx.scope}` : ctx.instanceId ? `inst:${ctx.instanceId}` : `tok:${apiToken}`;
    const memory = ctx.fingerprints(sha([prontuario, source, crmBaseUrl, crmToken ?? ''].join('|')));

    // Logger do pipeline escreve na linha do tempo da execução
    const log: Logger = {
      info: (m, e) => ctx.log.info(m, e),
      warn: (m, e) => ctx.log.warn(m, e),
      error: (m, e) => ctx.log.error(m, e),
      child: () => log,
    };

    const report = await runSync({
      adapter: getAdapter(prontuario),
      token: apiToken,
      http: ctx.http, // buscas no prontuário: cada chamada é registrada
      // milhares de envios ao CRM: só as falhas entram no log HTTP (o resultado de cada paciente vai em "itens")
      crm: dryRun ? undefined : new InfiniteCrmClient({ baseUrl: crmBaseUrl, token: crmToken!, http: ctx.newHttp({ logSuccess: false }) }),
      log,
      dryRun,
      sample: input.sample,
      // A prévia (dry-run) nunca mostra telefone/CPF inteiros: o registro da execução fica guardado por semanas
      reveal: false,
      delayMs: appConfig.crmDelayMs,
      maxConsecutiveFailures: appConfig.crmMaxConsecutiveFailures,
      // Amostra: envia os N pedidos (mesmo sem mudança) mas ainda registra o que foi enviado
      fingerprints: memory,
      full: input.full === true || input.sample !== undefined,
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

    const summary = report as unknown as Record<string, unknown>;
    if (report.status === 'failed') return { status: 'failed', error: report.stopReason, summary };
    // 'aborted' só acontece quando o motor já está encerrando a execução (cancelar/timeout/desligar)
    return { status: report.status === 'ok' ? 'ok' : 'partial', summary };
  },
});
