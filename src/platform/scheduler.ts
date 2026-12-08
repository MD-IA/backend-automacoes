import { CronExpressionParser } from 'cron-parser';
import type { Logger } from '../types.js';
import { ConflictError, ValidationError, type Engine } from './engine.js';
import type { Registry } from './registry.js';
import type { InstancesStore } from './stores.js';

/** Próximo disparo (ms) de uma expressão cron de 5 campos no fuso informado. Lança erro se inválida. */
export function nextFire(cron: string, tz: string, from: number): number {
  return CronExpressionParser.parse(cron, { currentDate: new Date(from), tz }).next().getTime();
}

export function validateSchedule(cron: string, tz: string): void {
  try {
    nextFire(cron, tz, Date.now());
  } catch (e) {
    throw new Error(`Agendamento inválido ("${cron}", fuso ${tz}): ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface SchedulerDeps {
  instances: InstancesStore;
  engine: Engine;
  registry: Registry;
  log: Logger;
  tickMs?: number;
}

/**
 * Agendador em processo: a cada ciclo, dispara as instâncias LIGADAS cujo horário chegou.
 * - O horário seguinte é gravado no banco (sobrevive a reinício) e calculado a partir de "agora":
 *   execuções perdidas enquanto o servidor estava fora NÃO são recuperadas em lote.
 * - Se a execução anterior da mesma chave ainda roda, o disparo é pulado e fica registrado como "ignorada".
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private readonly reported = new Set<string>();
  /** Quando o último ciclo terminou (o /health/ready acusa um agendador parado). */
  lastTickAt = Date.now();

  constructor(private readonly d: SchedulerDeps) {}

  start(): void {
    this.timer = setInterval(() => {
      // Um erro inesperado (ex.: banco travado) não pode matar o processo nem parar o agendador
      try {
        this.tick();
      } catch (e) {
        this.d.log.error('Falha no ciclo do agendador', { erro: e instanceof Error ? e.message : String(e) });
      }
    }, this.d.tickMs ?? 15_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  tick(now = Date.now()): string[] {
    const fired: string[] = [];
    for (const inst of this.d.instances.schedulable()) {
      const def = this.d.registry.get(inst.automationId);
      if (!def?.triggers?.schedule) {
        this.reportOnce(inst.id, `Instância "${inst.id}" tem agendamento, mas a automação "${inst.automationId}" não aceita agendamento (ou não existe)`);
        continue;
      }
      try {
        if (inst.nextRunAt === null) {
          this.d.instances.setNextRun(inst.id, nextFire(inst.scheduleCron!, inst.scheduleTz, now)); // 1º disparo = próxima ocorrência
          continue;
        }
        if (inst.nextRunAt > now) continue;
        this.d.instances.setNextRun(inst.id, nextFire(inst.scheduleCron!, inst.scheduleTz, now)); // pula as perdidas
      } catch (e) {
        this.reportOnce(inst.id, `Agendamento inválido na instância "${inst.id}": ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      const req = { automationId: inst.automationId, instanceId: inst.id, trigger: 'schedule' as const };
      try {
        this.d.engine.start(req);
        fired.push(inst.id);
      } catch (e) {
        if (e instanceof ConflictError) this.d.engine.record(req, 'ignored', `Disparo agendado pulado: a execução anterior (${e.runId}) ainda está em andamento`);
        else if (e instanceof ValidationError) this.d.engine.record(req, 'failed', e.message);
        else this.d.log.error('Falha ao disparar instância agendada', { instancia: inst.id, erro: e instanceof Error ? e.message : String(e) });
      }
    }
    this.lastTickAt = Date.now();
    return fired;
  }

  private reportOnce(key: string, msg: string): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.d.log.error(msg);
  }
}
