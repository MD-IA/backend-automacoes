import type { z } from 'zod';
import type { ContaConfig } from '../integrations/painel.js';
import type { HttpClient } from '../types.js';
import type { ItemStatus, TriggerType } from './stores.js';

/**
 * CONTRATO DE UMA AUTOMAÇÃO.
 * Cada automação é uma pasta em src/automations/<id>/ com um index.ts que exporta `defineAutomation({...})`
 * como default. A plataforma descobre sozinha.
 *
 * Quem decide O QUÊ roda, PARA QUEM e QUANDO é o painel (Supabase): ele chama POST /webhook/<caminho>
 * com { conta_id, automation_id }. A automação lê o resto (prontuário, tokens, variáveis) com `ctx.conta()`.
 */

export interface RunResult {
  /** Padrão 'ok'. Use 'ignored' quando não havia nada a fazer (ex.: automação desativada para a conta). */
  status?: 'ok' | 'partial' | 'ignored';
  /** Vira os cartões de resumo da execução. */
  summary?: Record<string, unknown>;
}

/** Rota POST /webhook/<path>, protegida pelo WEBHOOK_SECRET (é o endereço cadastrado no painel). */
export interface WebhookRoute {
  path: string;
  /** Ajusta o corpo recebido antes de validar. Lance ValidationError para responder 400. */
  map?: (body: Record<string, unknown>) => unknown;
}

export interface AutomationDef<I = any> {
  /** Estável e único (vira chave no banco). Ex.: 'sincronizar-pacientes'. */
  id: string;
  name: string;
  description?: string;
  /** Suba ao mudar o comportamento; fica registrado em cada execução. */
  version: string;
  /** Valida o corpo do webhook (depois do `map` da rota). Campos desconhecidos são descartados. */
  input?: z.ZodType<I>;
  /** Campos da entrada que são segredos: nunca vão ao banco nem aos logs. */
  secretInputs?: string[];
  /** Conta (conta_id do painel) da execução: vira o "escopo" usado nos filtros e na concorrência. */
  scopeOf?: (input: I) => string | undefined;
  /** Impede execuções simultâneas com a mesma chave. 'reject' = recusa (409); 'queue' = espera a anterior. */
  concurrency?: { key: (i: { input: I; scope?: string }) => string; onConflict?: 'reject' | 'queue' };
  timeoutMs?: number;
  /** Endereços que o painel chama (obrigatório: sem ao menos um, a plataforma recusa a automação). */
  webhooks?: WebhookRoute[];
  run(ctx: RunContext<I>): Promise<RunResult | void>;
}

export type Level = 'debug' | 'info' | 'warn' | 'error';

export interface RunContext<I = any> {
  readonly runId: string;
  readonly automationId: string;
  /** conta_id do painel. */
  readonly scope?: string;
  readonly trigger: TriggerType;
  readonly input: I;
  /** Dispara em cancelamento, timeout ou desligamento do servidor. Passe adiante (ex.: para o HTTP). */
  readonly signal: AbortSignal;
  readonly log: Record<Level, (message: string, data?: unknown) => void>;
  /** Etapa cronometrada: registra início, fim e duração (ou o erro) na linha do tempo. */
  step<T>(name: string, fn: () => Promise<T> | T): Promise<T>;
  /** Cliente HTTP com retry que REGISTRA cada chamada (método, host, status, tempo, erro) automaticamente. */
  readonly http: HttpClient;
  /** Outro cliente HTTP; com { logSuccess: false } só as falhas vão para o log (use em laços com milhares de chamadas). */
  newHttp(opts?: { logSuccess?: boolean }): HttpClient;
  /** Resultado de uma unidade processada (paciente, mensagem, agendamento…). Fica pesquisável. */
  item(key: string, status: ItemStatus, info?: { label?: string; detail?: string; error?: string }): void;
  progress(done: number, total?: number, note?: string): void;
  /** Memória persistente desta automação para esta conta (não expira com os logs). */
  readonly state: {
    get<T = unknown>(key: string): T | undefined;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    keys(prefix?: string): string[];
  };
  /**
   * Configuração da conta no painel (prontuário, tokens do Vault, variáveis). Os tokens já ficam censurados
   * nos logs. Informe o `automation_id` do painel para receber as variáveis dele. Lança erro se a conta não existir.
   */
  conta(painelAutomationId?: string): Promise<ContaConfig>;
  sleep(ms: number): Promise<void>;
  /** Registra um segredo obtido em tempo de execução para ser censurado dos logs. */
  redact(secret: string): void;
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export function defineAutomation<I>(def: AutomationDef<I>): AutomationDef<I> {
  return def;
}
