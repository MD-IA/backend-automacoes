import type { HttpClient, HttpRequest, HttpResponse } from './types.js';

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
}

interface Deps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isRetryableStatus = (s: number) => s === 408 || s === 425 || s === 429 || s >= 500;

/**
 * fetch com timeout e retry (rede, 408/425/429/5xx) com backoff exponencial.
 * Respeita o header Retry-After quando o servidor manda (ex.: rate limit).
 */
export class RetryingHttpClient implements HttpClient {
  private readonly fetchFn: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly retry: RetryOptions,
    deps: Deps = {},
  ) {
    this.fetchFn = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    const url = buildUrl(req.url, req.query);
    let attempt = 0;
    for (;;) {
      req.signal?.throwIfAborted();
      let waitHint: number | undefined;
      try {
        const res = await this.fetchFn(url, {
          method: req.method ?? 'GET',
          headers: {
            accept: 'application/json',
            ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...req.headers,
          },
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
          signal: combineSignals(req.signal, req.timeoutMs ?? 60_000),
        });
        const text = await res.text();
        if (res.ok) return { status: res.status, json: text ? safeJson(text) : null };
        const err = new HttpError(res.status, text.slice(0, 300), stripQuery(url));
        if (!isRetryableStatus(res.status) || attempt >= this.retry.maxRetries) throw err;
        waitHint = parseRetryAfter(res.headers.get('retry-after'));
      } catch (e) {
        if (e instanceof HttpError) {
          if (!isRetryableStatus(e.status) || attempt >= this.retry.maxRetries) throw e;
        } else if (req.signal?.aborted || attempt >= this.retry.maxRetries) {
          throw e; // cancelado pelo chamador, ou sem tentativas sobrando
        }
        // erro de rede/timeout -> cai no backoff abaixo
      }
      attempt++;
      const backoff = Math.min(this.retry.baseMs * 2 ** (attempt - 1), this.retry.maxMs);
      await this.sleep(Math.min(waitHint ?? backoff, this.retry.maxMs));
    }
  }
}

function buildUrl(url: string, query?: Record<string, string | number>): string {
  if (!query) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, String(v));
  return u.toString();
}

/** Nunca coloque segredo na query string, mas por garantia o erro não carrega a query. */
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
