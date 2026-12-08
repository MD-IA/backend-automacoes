export type ProntuarioId = 'feegow' | 'amplimed' | 'all4clinic' | 'asasaude';

/** Contato já normalizado e pronto para o CRM. Cada adapter monta o `metadata` com as chaves da sua conta. */
export interface Contact {
  /** Id do paciente no prontuário (usado para deduplicar e logar — nunca logamos nome/telefone). */
  sourceId: string;
  name: string;
  phoneNumber: string;
  metadata: Record<string, string>;
}

export type NormalizeResult = { contact: Contact } | { skip: SkipReason };
export type SkipReason = 'sem_nome' | 'sem_telefone' | 'sem_id';

export interface CrmOptions {
  upsertFields: string[];
  getIfExists: boolean;
}

export interface RawBatch {
  /** Descrição curta da página/janela, usada em log (ex.: "offset=5000"). */
  label: string;
  records: unknown[];
}

export interface FetchContext {
  token: string;
  /** Tamanho de página reduzido (modo amostra). Os adapters paginados usam min(padrão, pageSize). */
  pageSize?: number;
  http: HttpClient;
  log: Logger;
  /** Falha numa parte independente da busca (ex.: uma janela de datas) que não impede as demais. */
  onPartialFailure(label: string, err: unknown): void;
  signal?: AbortSignal;
}

export interface Adapter {
  id: ProntuarioId;
  label: string;
  crmOptions: CrmOptions;
  /** Cada prontuário pagina de um jeito; o adapter é dono dessa lógica. */
  fetchBatches(ctx: FetchContext): AsyncGenerator<RawBatch>;
  normalize(raw: unknown): NormalizeResult;
  dedupeKey(contact: Contact): string;
}

export interface HttpRequest {
  method?: 'GET' | 'POST';
  url: string;
  query?: Record<string, string | number>;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 'manual' = não segue redirecionamentos (devolve o 3xx). Padrão: segue. */
  redirect?: 'follow' | 'manual';
  /** Recusa hosts que resolvem para rede interna/privada (use para URLs vindas de usuário: proteção contra SSRF). */
  blockPrivateNetwork?: boolean;
  /** Recebe o status de cada tentativa (ex.: para desacelerar ao ver 429). */
  onStatus?: (status: number | undefined) => void;
}

export interface HttpResponse {
  status: number;
  /** Corpo já parseado como JSON (null se vazio). */
  json: unknown;
}

export interface HttpClient {
  request(req: HttpRequest): Promise<HttpResponse>;
}

export interface Logger {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export interface PreviewContact {
  sourceId: string;
  name: string;
  phoneNumber: string;
  metadata: Record<string, string>;
}

export interface SyncReport {
  prontuario: ProntuarioId;
  dryRun: boolean;
  /** Registros recebidos do prontuário, antes de qualquer filtro. */
  fetched: number;
  skipped: Partial<Record<SkipReason, number>>;
  duplicates: number;
  /** Contatos únicos e válidos encontrados no prontuário. */
  toSync: number;
  /** Já estavam no CRM exatamente iguais (enviados recentemente): não foram reenviados. */
  unchanged: number;
  /** Quantos precisaram ser enviados nesta execução (novos, alterados ou para revalidar). */
  pending: number;
  synced: number;
  failed: number;
  /** Partes da busca que falharam (ex.: janelas do Amplimed) — o resultado é parcial. */
  fetchFailures: string[];
  /** Amostra dos erros do CRM (só sourceId + status, sem dados pessoais). */
  errorSamples: string[];
  aborted: boolean;
  /** Modo amostra: limite de contatos válidos (busca e envio param ao atingir). */
  sample?: number;
  /** Um item por lote buscado (página/janela) com a quantidade de registros — mostra se a paginação funcionou. */
  batches: Array<{ label: string; records: number }>;
  /** Nomes dos campos do 1º registro recebido (sem valores): ajuda a achar divergência de formato. */
  fieldsSeen: string[];
  warnings: string[];
  /** Só no modo amostra: contatos (mascarados) e o payload exato que vai ao CRM. */
  preview?: { contacts: PreviewContact[]; crmPayload: unknown };
  /** Por que o envio parou antes do fim (token recusado, muitas falhas seguidas…). */
  stopReason?: string;
  /** 'partial' = terminou, mas faltou buscar alguma parte ou houve falhas no CRM. 'failed' = o envio foi interrompido (stopReason). */
  status: 'ok' | 'partial' | 'aborted' | 'failed';
  durationMs: number;
}
