import type { HttpClient, HttpRequest, HttpResponse } from './types.js';
import { assertPublicHttpUrl } from './util/net-guard.js';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly bodySnippet: string,
    public readonly url: string,
  ) {
    super(`HTTP ${status} em ${url}`);
    this.name = 'HttpError';
  }
}

export interface RetryOptions {
  /** Tentativas EXTRAS além da primeira. */
  maxRetries: number;
  baseMs: number;
  maxMs: number;
  /** Maior resposta aceita (bytes). Protege a memória contra respostas gigantes. Padrão: 50 MB. */
  maxResponseBytes?: number;
}

/** Resultado de CADA tentativa, para a plataforma registrar nos logs da execução. */
export interface AttemptInfo {
  method: string;
  /** URL completa, com query (a plataforma censura parâmetros sensíveis). */
  url: string;
  attempt: number;
  ms: number;
  ok: boolean;
  status?: number;
  bytes?: number;
  error?: string;
  /** Início do corpo da resposta, só quando deu erro. */
  bodySnippet?: string;
  /** Início do corpo enviado, só quando deu erro. */
  body?: string;
  willRetry: boolean;
}

interface Deps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  onAttempt?: (a: AttemptInfo) => void;
  /** Gerador aleatório do jitter (testes passam um fixo). */
  random?: () => number;
  /** Checagem de URL pública (SSRF), substituível em testes. */
  assertPublic?: (url: string) => Promise<void>;
}

export class ResponseTooLargeError extends Error {
  constructor(max: number) {
    super(`Resposta maior que o limite de ${Math.round(max / 1e6)} MB`);
    this.name = 'ResponseTooLargeError';
  }
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isRetryableStatus = (s: number) => s === 408 || s === 425 || s === 429 || s >= 500;

/**
 * fetch com timeout e retry (rede, 408/425/429/5xx) com backoff exponencial e "full jitter"
 * (espera aleatória entre 0 e o teto da tentativa: clientes em paralelo não repetem todos no mesmo instante).
 * Respeita o header Retry-After quando o servidor manda (ex.: rate limit).
 */
export class RetryingHttpClient implements HttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onAttempt?: (a: AttemptInfo) => void;
  private readonly random: () => number;
  private readonly assertPublic: (url: string) => Promise<void>;

  constructor(
    private readonly retry: RetryOptions,
    deps: Deps = {},
  ) {
    this.fetchFn = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onAttempt = deps.onAttempt;
    this.random = deps.random ?? Math.random;
    this.assertPublic = deps.assertPublic ?? assertPublicHttpUrl;
  }

  private report(a: AttemptInfo): void {
    try {
      this.onAttempt?.(a);
    } catch {
      /* observar nunca pode quebrar a requisição */
    }
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    const url = buildUrl(req.url, req.query);
    const method = req.method ?? 'GET';
    const bodyText = req.body !== undefined ? JSON.stringify(req.body).slice(0, 2000) : undefined;
    const maxBytes = this.retry.maxResponseBytes ?? 50_000_000;
    if (req.blockPrivateNetwork) await this.assertPublic(url);
    let attempt = 0;
    for (;;) {
      req.signal?.throwIfAborted();
      attempt++;
      const t0 = Date.now();
      let waitHint: number | undefined;
      try {
        const res = await this.fetchFn(url, {
          method,
          headers: {
            accept: 'application/json',
            ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...req.headers,
          },
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
          signal: combineSignals(req.signal, req.timeoutMs ?? 60_000),
          redirect: req.redirect ?? 'follow',
        });
        const text = await readLimited(res, maxBytes);
        const ms = Date.now() - t0;
        safeCall(req.onStatus, res.status);
        if (res.ok) {
          this.report({ method, url, attempt, ms, ok: true, status: res.status, bytes: text.length, willRetry: false });
          return { status: res.status, json: text ? safeJson(text) : null };
        }
        const err = new HttpError(res.status, text.slice(0, 300), stripQuery(url));
        const willRetry = isRetryableStatus(res.status) && attempt <= this.retry.maxRetries;
        this.report({ method, url, attempt, ms, ok: false, status: res.status, bytes: text.length, bodySnippet: text.slice(0, 1000), body: bodyText, willRetry });
        if (!willRetry) throw err;
        waitHint = parseRetryAfter(res.headers.get('retry-after'));
      } catch (e) {
        if (e instanceof HttpError || e instanceof ResponseTooLargeError) throw e;
        safeCall(req.onStatus, undefined);
        const willRetry = !req.signal?.aborted && attempt <= this.retry.maxRetries;
        this.report({ method, url, attempt, ms: Date.now() - t0, ok: false, error: e instanceof Error ? e.message : String(e), body: bodyText, willRetry });
        if (!willRetry) throw e; // cancelado pelo chamador, ou sem tentativas sobrando
        // erro de rede/timeout -> cai no backoff abaixo
      }
      const ceiling = Math.min(this.retry.baseMs * 2 ** (attempt - 1), this.retry.maxMs);
      const backoff = Math.round(ceiling * this.random()); // full jitter
      await this.sleep(Math.min(waitHint ?? backoff, this.retry.maxMs));
    }
  }
}

function safeCall(fn: ((s: number | undefined) => void) | undefined, v: number | undefined): void {
  try {
    fn?.(v);
  } catch {
    /* observador nunca quebra a requisição */
  }
}

/** Lê o corpo como texto, abortando se passar de `max` bytes (sem carregar tudo antes de checar). */
async function readLimited(res: Response, max: number): Promise<string> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new ResponseTooLargeError(max);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError(max);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function buildUrl(url: string, query?: Record<string, string | number>): string {
  if (!query) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  return u.toString();
}

/** O erro não carrega a query string (pode ter dado sensível). */
const stripQuery = (url: string) => url.split('?')[0] ?? url;

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const secs = Number(v);
  if (Number.isFinite(secs)) return secs * 1000;
  const when = Date.parse(v);
  return Number.isNaN(when) ? undefined : Math.max(0, when - Date.now());
}

function combineSignals(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const t = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, t]) : t;
}
