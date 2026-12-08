/**
 * Ritmo adaptativo (AIMD, o mesmo princípio do controle de congestionamento do TCP):
 * começa no intervalo mínimo entre chamadas; a cada sinal de sobrecarga (429, 5xx, erro de rede) DOBRA o intervalo;
 * a cada sucesso reduz 10%, até voltar ao mínimo. Assim usa a capacidade que o servidor aguenta, sem insistir quando ele reclama.
 */
export class Pacer {
  private current: number;
  private last = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly minMs: number,
    private readonly sleep: (ms: number) => Promise<void>,
    private readonly maxMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {
    this.current = minMs;
  }

  get intervalMs(): number {
    return this.current;
  }

  /** Espera o necessário para respeitar o intervalo desde a chamada anterior. */
  async wait(): Promise<void> {
    const delay = this.last + this.current - this.now();
    if (delay > 0) await this.sleep(delay);
    this.last = this.now();
  }

  /** Servidor sinalizou sobrecarga. */
  throttled(): void {
    this.current = Math.min(this.maxMs, Math.max(this.current * 2, 1000));
  }

  /** Chamada bem-sucedida. */
  ok(): void {
    this.current = Math.max(this.minMs, Math.floor(this.current * 0.9));
  }

  /** Classifica um status HTTP (undefined = erro de rede/timeout). */
  observe(status: number | undefined): void {
    if (status === undefined || status === 429 || status >= 500) this.throttled();
    else if (status < 400) this.ok();
  }
}
