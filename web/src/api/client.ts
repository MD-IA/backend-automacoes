export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

let csrf = '';
export const setCsrf = (v: string) => (csrf = v);
const unauthorizedListeners = new Set<() => void>();
export const onUnauthorized = (fn: () => void) => (unauthorizedListeners.add(fn), () => void unauthorizedListeners.delete(fn));

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrf) headers['x-csrf-token'] = csrf;
  let res: Response;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  } catch {
    throw new ApiError(0, 'Sem conexão com o servidor');
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* resposta não é JSON */
  }
  if (!res.ok) {
    const j = (json ?? {}) as { error?: string };
    if (res.status === 401 && path !== '/api/login') unauthorizedListeners.forEach((f) => f());
    throw new ApiError(res.status, j.error ?? `Erro ${res.status}`, (json ?? {}) as Record<string, unknown>);
  }
  return json as T;
}

export const get = <T,>(path: string) => api<T>('GET', path);
export const post = <T,>(path: string, body?: unknown) => api<T>('POST', path, body ?? {});
export const patch = <T,>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const del = <T,>(path: string) => api<T>('DELETE', path);

export function qs(params: Record<string, string | number | boolean | undefined | null | string[]>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    u.set(k, Array.isArray(v) ? v.join(',') : v === true ? '1' : String(v));
  }
  const s = u.toString();
  return s ? `?${s}` : '';
}
