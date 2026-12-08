import type { Logger } from '../types.js';
import { ConflictError, ShuttingDownError, ValidationError, type Engine } from './engine.js';
import type { Registry } from './registry.js';
import type { InboxRow, InboxStore, InstancesStore } from './stores.js';

export interface InboxWorkerDeps {
  inbox: InboxStore;
  instances: InstancesStore;
  engine: Engine;
  registry: Registry;
  log: Logger;
  tickMs?: number;
  /** Quantas entradas processa ao mesmo tempo. */
  concurrency?: number;
  /** Chamado quando uma entrada esgota as tentativas (alertas). */
  onExhausted?: (row: InboxRow, reason: string) => void;
}

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_MS = 30_000;

/**
 * Processa a fila de entrada (webhooks recebidos): cada item vira uma execução da automação da instância.
 * Entrega "pelo menos uma vez": falhou → tenta de novo com espera crescente até o limite de tentativas.
 */
export class InboxWorker {
  private timer?: NodeJS.Timeout;
  private busy = 0;
  private readonly inflight = new Set<Promise<void>>();

  constructor(private readonly d: InboxWorkerDeps) {}

  start(): void {
    this.timer = setInterval(() => this.safeTick(), this.d.tickMs ?? 1000);
    this.timer.unref();
    this.kick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.inflight]);
  }

  /** Processa já, sem esperar o próximo ciclo (chamado quando chega um webhook). */
  kick(): void {
    setImmediate(() => this.safeTick());
  }

  private safeTick(): void {
    try {
      this.tick();
    } catch (e) {
      this.d.log.error('Falha no ciclo da fila de entrada', { erro: e instanceof Error ? e.message : String(e) });
    }
  }

  tick(now = Date.now()): void {
    const free = (this.d.concurrency ?? 4) - this.busy;
    if (free <= 0) return;
    for (const row of this.d.inbox.claim(free, now)) {
      this.busy++;
      const p = this.process(row)
        .catch((e) => {
          // Erro do próprio banco ao registrar o resultado: a entrada volta para a fila depois (recoverProcessing)
          this.d.log.error('Falha ao processar entrada da fila', { entrada: row.id, erro: e instanceof Error ? e.message : String(e) });
        })
        .finally(() => {
          this.busy--;
          this.inflight.delete(p);
        });
      this.inflight.add(p);
    }
  }

  private async process(row: InboxRow): Promise<void> {
    const { inbox, instances, engine, registry } = this.d;
    const inst = instances.get(row.instanceId);
    const def = inst && registry.get(inst.automationId);
    if (!inst || !def) return inbox.finish(row.id, { status: 'failed', reason: 'Instância ou automação não existe mais' });
    if (!inst.enabled) return inbox.finish(row.id, { status: 'ignored', reason: 'Instância desligada' });

    const req = { automationId: inst.automationId, instanceId: inst.id, trigger: 'inbox' as const, input: row.payload };
    try {
      const { run, done } = engine.start(req);
      const final = await done;
      if (final.status === 'ok' || final.status === 'partial') inbox.finish(row.id, { status: 'done', runId: run.id });
      else if (final.status === 'ignored') inbox.finish(row.id, { status: 'ignored', runId: run.id, reason: String((final.summary as { motivo?: string } | null)?.motivo ?? 'Nada a fazer') });
      // Interrompida (deploy/reinício) não é culpa da entrada: tenta de novo sem gastar tentativa
      else if (final.status === 'interrupted') inbox.retryAt(row.id, Date.now() + 5000, 'Execução interrompida (reinício do servidor): será refeita', run.id, true);
      else this.retryOrFail(row, def.triggers?.inbound, final.error ?? `Execução terminou como "${final.status}"`, run.id);
    } catch (e) {
      if (e instanceof ConflictError) return inbox.retryAt(row.id, Date.now() + 5000, 'Ocupado: aguardando a execução anterior', undefined, true);
      if (e instanceof ShuttingDownError) return inbox.retryAt(row.id, Date.now() + 5000, 'Servidor reiniciando: será processada em seguida', undefined, true);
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
      this.d.log.warn('Entrada esgotou as tentativas', { entrada: row.id, instancia: row.instanceId, motivo: reason });
      this.d.inbox.finish(row.id, { status: 'failed', runId, reason: `Falhou após ${row.attempts} tentativa(s): ${reason}` });
      try {
        this.d.onExhausted?.(row, reason);
      } catch {
        /* alerta é best-effort */
      }
      return;
    }
    this.d.inbox.retryAt(row.id, Date.now() + (cfg?.retryDelayMs ?? DEFAULT_RETRY_MS) * row.attempts, reason, runId);
  }
}
