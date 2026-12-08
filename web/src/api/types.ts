export type RunStatus = 'queued' | 'running' | 'ok' | 'partial' | 'ignored' | 'failed' | 'cancelled' | 'interrupted';
export type TriggerType = 'webhook' | 'schedule' | 'manual' | 'inbox' | 'api';
export type ItemStatus = 'ok' | 'failed' | 'skipped';
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

export interface RunSummary {
  id: string;
  automationId: string;
  automationName: string;
  scope: string | null;
  trigger: TriggerType;
  status: RunStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  itemsOk: number;
  itemsFailed: number;
  itemsSkipped: number;
  error: string | null;
  progress: { done: number; total?: number; note?: string } | null;
}

export interface RunDetail extends RunSummary {
  automationVersion: string | null;
  input: unknown;
  result: unknown;
  parentRunId: string | null;
  eventCounts: Partial<Record<EventLevel, number>>;
  live: boolean;
}

export interface EventRow {
  id: number;
  runId: string;
  ts: number;
  level: EventLevel;
  kind: 'log' | 'step' | 'http' | 'progress' | 'system';
  step: string | null;
  message: string;
  data: unknown;
}

export interface ItemRow {
  id: number;
  runId: string;
  ts: number;
  key: string;
  status: ItemStatus;
  label: string | null;
  detail: string | null;
  error: string | null;
}

export interface ErrorGroup {
  source: 'item' | 'event';
  message: string;
  count: number;
  samples: Array<{ key?: string; label?: string | null; eventId?: number }>;
  firstAt: number;
  lastAt: number;
}

export interface Page<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface Overview {
  now: number;
  totals: Record<'24h' | '7d' | '30d', Partial<Record<RunStatus, number>>>;
  daily: Array<{ day: string; ok: number; partial: number; failed: number; other: number }>;
  running: RunSummary[];
  attention: RunSummary[];
  automations: Array<{
    id: string;
    name: string;
    lastRun: RunSummary | null;
    successRate7d: number | null;
    runs7d: number;
    enabled: boolean;
    nextRunAt: number | null;
  }>;
  inbox: Record<string, number>;
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  default?: unknown;
  description?: string;
  title?: string;
  format?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  items?: JsonSchema;
  'x-secret'?: boolean;
  anyOf?: JsonSchema[];
}

/** Uma automação com a sua configuração e o seu webhook de entrada (toda automação tem um). */
export interface AutomationInfo {
  id: string;
  name: string;
  description: string | null;
  version: string;
  inputSchema: JsonSchema | null;
  configSchema: JsonSchema | null;
  /** Papéis de conexão que a automação exige. */
  connections: Record<string, { systems: string[]; optional?: boolean; description?: string }>;
  triggers: { schedule: boolean; webhooks: string[] };
  enabled: boolean;
  config: Record<string, unknown>;
  /** papel -> id da Conexão usada quando o corpo do webhook não traz credenciais */
  connectionLinks: Record<string, string>;
  scheduleCron: string | null;
  scheduleTz: string;
  nextRunAt: number | null;
  updatedAt: number;
  lastRun: RunSummary | null;
  webhookPath: string;
}

export interface ConnectionView {
  id: string;
  system: string;
  name: string;
  config: Record<string, unknown>;
  secretKeys: string[];
  createdAt: number;
  updatedAt: number;
  usedBy: string[];
}

export interface InboxRow {
  id: number;
  automationId: string;
  automationName: string;
  idempotencyKey: string | null;
  status: 'pending' | 'processing' | 'done' | 'ignored' | 'failed';
  attempts: number;
  reason: string | null;
  runId: string | null;
  receivedAt: number;
  finishedAt: number | null;
  payloadPreview?: string;
  payload?: unknown;
}

export interface SearchHit {
  id: number;
  runId: string;
  ts: number;
  automationId: string;
  runStatus: RunStatus | null;
  scope: string | null;
  runAt: number | null;
  // eventos
  level?: EventLevel;
  kind?: string;
  message?: string;
  data?: unknown;
  // itens
  key?: string;
  status?: ItemStatus;
  label?: string | null;
  detail?: string | null;
  error?: string | null;
}

export interface Me {
  user: { id: number; username: string };
  csrf: string;
  timezone: string;
  retentionDays: number;
}
