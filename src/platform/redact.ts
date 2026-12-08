const SENSITIVE_KEY = /(authorization|token|secret|password|passwd|senha|api[-_]?key|x-access-token|x-authorization|cookie|credential)/i;
const MASK = '[censurado]';
const MIN_SECRET_LENGTH = 6;

/**
 * Censura segredos em qualquer texto/objeto que vá para o banco ou para o log.
 * Dois mecanismos: (1) por NOME de campo (Authorization, token, senha…) e
 * (2) por VALOR: todo segredo conhecido (token de entrada, credencial de conexão) é trocado onde aparecer.
 */
export class Redactor {
  private readonly secrets = new Set<string>();

  constructor(initial: Iterable<string> = []) {
    for (const s of initial) this.add(s);
  }

  add(secret: unknown): void {
    if (typeof secret === 'string' && secret.trim().length >= MIN_SECRET_LENGTH) this.secrets.add(secret.trim());
  }

  text(s: string): string {
    let out = s;
    for (const secret of this.secrets) if (out.includes(secret)) out = out.split(secret).join(MASK);
    return out;
  }

  /** Percorre objetos/arrays; devolve uma cópia censurada. */
  deep(v: unknown, depth = 0): unknown {
    if (typeof v === 'string') return this.text(v);
    if (v === null || typeof v !== 'object') return v;
    if (depth > 8) return '[profundo demais]';
    if (Array.isArray(v)) return v.map((x) => this.deep(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = SENSITIVE_KEY.test(k) && typeof val !== 'object' ? MASK : this.deep(val, depth + 1);
    return out;
  }

  /** Remove valores de parâmetros sensíveis de uma URL (?token=…). */
  url(u: string): string {
    try {
      const url = new URL(u);
      for (const k of [...url.searchParams.keys()]) if (SENSITIVE_KEY.test(k)) url.searchParams.set(k, MASK);
      return this.text(url.toString());
    } catch {
      return this.text(u);
    }
  }
}
