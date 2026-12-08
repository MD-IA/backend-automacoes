import type { z } from 'zod';
import type { HttpClient } from '../types.js';
import type { ConnectionFull, ItemStatus, TriggerType } from './stores.js';

/**
 * CONTRATO DE UMA AUTOMAÇÃO.
 * Cada automação é uma pasta em src/automations/<id>/ com um index.ts que exporta `defineAutomation({...})`
 * como default. A plataforma descobre sozinha; nenhuma tela ou tabela conhece automações específicas.
 */

export interface ConnectionRequirement {
  /** Sistemas aceitos para este papel (ex.: ['feegow', 'amplimed']). */
  systems: string[];
  optional?: boolean;
  description?: string;
}

export interface RunResult {
  /**
   * Padrão 'ok'. Use 'ignored' quando não havia nada a fazer (ex.: mensagem de quem não é paciente).
   * 'failed' encerra como falha SEM perder o resumo (diferente de lançar um erro); informe `error`.
   */
  status?: 'ok' | 'partial' | 'ignored' | 'failed';
  /** Vira os cartões de resumo da execução. */
  summary?: Record<string, unknown>;
  /** Mensagem de erro quando status = 'failed'. */
  error?: string;
}

/** Resultado de ctx.once. */
export interface OnceResult<T> {
  /** true = o efeito rodou AGORA; false = já tinha rodado antes (ou o resultado anterior é incerto) e foi pulado. */
  ran: boolean;
  result?: T;
  /** Uma execução anterior começou este efeito e parou no meio (queda): não dá para saber se ele aconteceu. */
  uncertain?: boolean;
}

export interface ConcurrencyInfo<I, C> {
  input: I;
  config: C;
  instanceId?: string;
  scope?: string;
}

/** Rota POST /webhook/<path>, protegida pelo WEBHOOK_SECRET global (ex.: o Painel). */
export interface WebhookRoute {
  path: string;
  /** Ajusta o corpo recebido antes de validar. Lance ValidationError para responder 400. */
  map?: (body: Record<string, unknown>) => unknown;
}

export interface AutomationDef<I = any, C = any> {
  /** Estável e único (vira URL e chave no banco). Ex.: 'sincronizar-pacientes'. */
  id: string;
  name: string;
  description?: string;
  /** Suba ao mudar o comportamento; fica registrado em cada execução. */
  version: string;
  /** Valida a entrada de qualquer gatilho (e gera o formulário "Executar agora" na interface). */
  input?: z.ZodType<I>;
  /** Valida a configuração de cada instância (ex.: horário, mensagem, opções). */
  config?: z.ZodType<C>;
  /** Campos da entrada que são segredos: nunca vão ao banco nem aos logs. */
  secretInputs?: string[];
  /** Credenciais necessárias, por papel. A instância liga cada papel a uma Conexão cadastrada. */
  connections?: Record<string, ConnectionRequirement>;
  /** Escopo da execução (ex.: clínica) quando a instância não define um. */
  scopeOf?: (input: I, config: C) => string | undefined;
  /** Impede execuções simultâneas com a mesma chave. 'reject' = recusa (409); 'queue' = espera a anterior. */
  concurrency?: { key: (i: ConcurrencyInfo<I, C>) => string; onConflict?: 'reject' | 'queue' };
  timeoutMs?: number;
  triggers?: {
    /** Pode ter agendamento (cron) por instância. */
    schedule?: boolean;
    /** Recebe webhooks de sistemas externos em /hooks/<instância>/<token> (fila durável, com retry). */
    inbound?: {
      /** Chave que identifica a mesma entrega repetida (ex.: id da mensagem). */
      idempotencyKey?: (body: unknown) => string | undefined;
      maxAttempts?: number;
      retryDelayMs?: number;
    };
    webhooks?: WebhookRoute[];
  };
  run(ctx: RunContext<I, C>): Promise<RunResult | void>;
}

export type Level = 'debug' | 'info' | 'warn' | 'error';

export interface RunContext<I = any, C = any> {
  readonly runId: string;
  readonly automationId: string;
  readonly instanceId?: string;
  readonly scope?: string;
  readonly trigger: TriggerType;
  readonly input: I;
  readonly config: C;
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
  /** Memória persistente desta instância (não expira com os logs). */
  readonly state: {
    get<T = unknown>(key: string): T | undefined;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    keys(prefix?: string): string[];
  };
  /** Credenciais da Conexão ligada a este papel. Lança erro se não houver. */
  connection(role: string): ConnectionFull;
  tryConnection(role: string): ConnectionFull | undefined;
  sleep(ms: number): Promise<void>;
  /** Registra um segredo obtido em tempo de execução para ser censurado dos logs. */
  redact(secret: string): void;
  /**
   * Executa um EFEITO COLATERAL no máximo uma vez por chave (ex.: `whatsapp:<agendamento>:confirmacao`), mesmo com
   * retry da fila, reinício do servidor ou execuções repetidas. Gravado no banco antes do efeito.
   * Se uma execução anterior caiu no meio do efeito, o resultado é incerto: por padrão PULA (não repete);
   * use { onUncertain: 'retry' } quando repetir for inofensivo.
   */
  once<T>(key: string, fn: () => Promise<T> | T, opts?: { onUncertain?: 'skip' | 'retry' }): Promise<OnceResult<T>>;
  /**
   * Memória do que já foi enviado a um destino (hash por chave), para enviar só o que mudou.
   * `namespace` identifica o destino (ex.: hash de prontuário + clínica + conta do CRM).
   */
  fingerprints(namespace: string): {
    load(): Map<string, { hash: string; at: number }>;
    set(key: string, hash: string): void;
    clear(): number;
  };
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export function defineAutomation<I, C>(def: AutomationDef<I, C>): AutomationDef<I, C> {
  return def;
}
