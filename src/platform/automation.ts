import type { z } from 'zod';
import type { HttpClient } from '../types.js';
import type { ConnectionFull, ItemStatus, TriggerType } from './stores.js';

/**
 * CONTRATO DE UMA AUTOMAÇÃO.
 * Cada automação é uma pasta em src/automations/<id>/ com um index.ts que exporta `defineAutomation({...})`
 * como default. A plataforma descobre sozinha; nenhuma tela ou tabela conhece automações específicas.
 *
 * TODA automação recebe dados por webhook: POST /hooks/<id da automação>/<token> (o token é gerado pela plataforma
 * e aparece no painel). O corpo recebido vira a entrada (`input`) da execução.
 */

export interface ConnectionRequirement {
  /** Sistemas aceitos para este papel (ex.: ['feegow', 'amplimed']). */
  systems: string[];
  optional?: boolean;
  description?: string;
}

export interface RunResult {
  /** Padrão 'ok'. Use 'ignored' quando não havia nada a fazer (ex.: mensagem de quem não é paciente). */
  status?: 'ok' | 'partial' | 'ignored';
  /** Vira os cartões de resumo da execução. */
  summary?: Record<string, unknown>;
}

export interface ConcurrencyInfo<I, C> {
  input: I;
  config: C;
  scope?: string;
}

/** Rota extra POST /webhook/<path>, protegida pelo WEBHOOK_SECRET global (ex.: o Painel). Opcional; o webhook padrão de toda automação é /hooks/<id>/<token>. */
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
  /** Valida a configuração da automação (editada no painel: ex.: mensagem, opções). */
  config?: z.ZodType<C>;
  /** Campos da entrada que são segredos: nunca vão ao banco nem aos logs. */
  secretInputs?: string[];
  /** Credenciais necessárias, por papel. No painel, cada papel é ligado a uma Conexão cadastrada (usada quando a entrada não traz credenciais). */
  connections?: Record<string, ConnectionRequirement>;
  /** Escopo da execução (ex.: clínica), tirado da entrada. */
  scopeOf?: (input: I, config: C) => string | undefined;
  /** Impede execuções simultâneas com a mesma chave. 'reject' = recusa (409); 'queue' = espera a anterior. */
  concurrency?: { key: (i: ConcurrencyInfo<I, C>) => string; onConflict?: 'reject' | 'queue' };
  timeoutMs?: number;
  triggers?: {
    /** Aceita também agendamento (cron), configurado no painel. */
    schedule?: boolean;
    /**
     * Ajustes do webhook de entrada /hooks/<id>/<token> (fila durável, com retry). O webhook existe SEMPRE;
     * isto só personaliza como o corpo é tratado.
     */
    inbound?: {
      /** Chave que identifica a mesma entrega repetida (ex.: id da mensagem). */
      idempotencyKey?: (body: unknown) => string | undefined;
      /** Ajusta o corpo recebido antes de validar com `input`. Lance ValidationError para marcar a entrada como inválida. */
      map?: (body: unknown) => unknown;
      maxAttempts?: number;
      retryDelayMs?: number;
    };
    /** Rotas extras de gatilho avulso (segredo global), ex.: o Painel. */
    webhooks?: WebhookRoute[];
  };
  run(ctx: RunContext<I, C>): Promise<RunResult | void>;
}

export type Level = 'debug' | 'info' | 'warn' | 'error';

export interface RunContext<I = any, C = any> {
  readonly runId: string;
  readonly automationId: string;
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
  /** Memória persistente desta automação (por escopo; não expira com os logs). */
  readonly state: {
    get<T = unknown>(key: string): T | undefined;
    set(key: string, value: unknown): void;
    delete(key: string): void;
    keys(prefix?: string): string[];
  };
  /** Credenciais da Conexão ligada a este papel nas configurações da automação. Lança erro se não houver. */
  connection(role: string): ConnectionFull;
  tryConnection(role: string): ConnectionFull | undefined;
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

export function defineAutomation<I, C>(def: AutomationDef<I, C>): AutomationDef<I, C> {
  return def;
}
