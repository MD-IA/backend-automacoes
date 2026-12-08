import type { Logger } from '../types.js';
import { ConflictError, ValidationError, type Engine } from './engine.js';
import type { Registry } from './registry.js';
import type { InboxRow, InboxStore, SettingsStore } from './stores.js';

export interface InboxWorkerDeps {
  inbox: InboxStore;
  settings: SettingsStore;
  engine: Engine;
  registry: Registry;
  log: Logger;
  tickMs?: number;
  /** Quantas entradas processa ao mesmo tempo. */
  concurrency?: number;
}

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 30_000;

/**
 * Processa a fila de entrada (webhooks recebidos): cada item vira uma execução da automação dona do webhook.
 * Entrega "pelo menos uma vez": falhou → tenta de novo com espera crescente até o limite de tentativas.
 */
export class InboxWorker {
  private timer?: NodeJS.Timeout;
  private busy = 0;
  private readonly inflight = new Set<Promise<void>>();

  constructor(private readonly d: InboxWorkerDeps) {}

  start(): void {
    this.timer = setInterval(() => this.tick(), this.d.tickMs ?? 1000);
    this.timer.unref();
    this.kick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.inflight]);
  }

  /** Processa já, sem esperar o próximo ciclo (chamado quando chega um webhook). */
  kick(): void {
    setImmediate(() => this.tick());
  }

  tick(now = Date.now()): void {
    const free = (this.d.concurrency ?? 4) - this.busy;
    if (free <= 0) return;
    for (const row of this.d.inbox.claim(free, now)) {
      this.busy++;
      const p = this.process(row).finally(() => {
        this.busy--;
        this.inflight.delete(p);
      });
      this.inflight.add(p);
    }
  }

  private async process(row: InboxRow): Promise<void> {
    const { inbox, settings, engine, registry } = this.d;
    const def = registry.get(row.automationId);
    if (!def) return inbox.finish(row.id, { status: 'failed', reason: 'A automação não existe mais' });
    if (!settings.ensure(def.id).enabled) return inbox.finish(row.id, { status: 'ignored', reason: 'Automação desligada' });

    const req = { automationId: def.id, trigger: 'inbox' as const, input: row.payload };
    try {
      req.input = def.triggers?.inbound?.map ? def.triggers.inbound.map(row.payload) : row.payload;
      const { run, done } = engine.start(req);
      const final = await done;
      if (final.status === 'ok' || final.status === 'partial') inbox.finish(row.id, { status: 'done', runId: run.id });
      else if (final.status === 'ignored') inbox.finish(row.id, { status: 'ignored', runId: run.id, reason: String((final.summary as { motivo?: string } | null)?.motivo ?? 'Nada a fazer') });
      else this.retryOrFail(row, def.triggers?.inbound, final.error ?? `Execução terminou como "${final.status}"`, run.id);
    } catch (e) {
      if (e instanceof ConflictError) return inbox.retryAt(row.id, Date.now() + 5000, 'Ocupado: aguardando a execução anterior', undefined, true);
      if (e instanceof ValidationError) {
        engine.record(req, 'failed', `Entrada inválida: ${e.message}`);
        return inbox.finish(row.id, { status: 'failed', reason: `Entrada inválida: ${e.message}` }); // repetir não adianta
      }
      this.retryOrFail(row, def.triggers?.inbound, e instanceof Error ? e.message : String(e));
    }
  }

  private retryOrFail(row: InboxRow, cfg: { maxAttempts?: number; retryDelayMs?: number } | undefined, reason: string, runId?: string): void {
    const max = cfg?.maxAttempts ?? DEFAULT_ATTEMPTS;
    if (row.attempts >= max) {
      this.d.log.warn('Entrada esgotou as tentativas', { entrada: row.id, automacao: row.automationId, motivo: reason });
      return this.d.inbox.finish(row.id, { status: 'failed', runId, reason: `Falhou após ${row.attempts} tentativa(s): ${reason}` });
    }
    this.d.inbox.retryAt(row.id, Date.now() + (cfg?.retryDelayMs ?? DEFAULT_RETRY_MS) * row.attempts, reason, runId);
  }
}
