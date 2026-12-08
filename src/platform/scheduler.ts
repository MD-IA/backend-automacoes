import { CronExpressionParser } from 'cron-parser';
import type { Logger } from '../types.js';
import { ConflictError, ValidationError, type Engine } from './engine.js';
import type { Registry } from './registry.js';
import type { SettingsStore } from './stores.js';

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
  settings: SettingsStore;
  engine: Engine;
  registry: Registry;
  log: Logger;
  tickMs?: number;
}

/**
 * Agendador em processo: a cada ciclo, dispara as automações LIGADAS (com agendamento) cujo horário chegou.
 * - O horário seguinte é gravado no banco (sobrevive a reinício) e calculado a partir de "agora":
 *   execuções perdidas enquanto o servidor estava fora NÃO são recuperadas em lote.
 * - Se a execução anterior da mesma chave ainda roda, o disparo é pulado e fica registrado como "ignorada".
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private readonly reported = new Set<string>();

  constructor(private readonly d: SchedulerDeps) {}

  start(): void {
    this.timer = setInterval(() => this.tick(), this.d.tickMs ?? 15_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  tick(now = Date.now()): string[] {
    const fired: string[] = [];
    for (const st of this.d.settings.schedulable()) {
      const def = this.d.registry.get(st.automationId);
      if (!def?.triggers?.schedule) {
        this.reportOnce(st.automationId, `A automação "${st.automationId}" tem agendamento, mas não aceita agendamento (ou não existe)`);
        continue;
      }
      try {
        if (st.nextRunAt === null) {
          this.d.settings.setNextRun(st.automationId, nextFire(st.scheduleCron!, st.scheduleTz, now)); // 1º disparo = próxima ocorrência
          continue;
        }
        if (st.nextRunAt > now) continue;
        this.d.settings.setNextRun(st.automationId, nextFire(st.scheduleCron!, st.scheduleTz, now)); // pula as perdidas
      } catch (e) {
        this.reportOnce(st.automationId, `Agendamento inválido na automação "${st.automationId}": ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      const req = { automationId: st.automationId, trigger: 'schedule' as const };
      try {
        this.d.engine.start(req);
        fired.push(st.automationId);
      } catch (e) {
        if (e instanceof ConflictError) this.d.engine.record(req, 'ignored', `Disparo agendado pulado: a execução anterior (${e.runId}) ainda está em andamento`);
        else if (e instanceof ValidationError) this.d.engine.record(req, 'failed', e.message);
        else this.d.log.error('Falha ao disparar automação agendada', { automacao: st.automationId, erro: e instanceof Error ? e.message : String(e) });
      }
    }
    return fired;
  }

  private reportOnce(key: string, msg: string): void {
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.d.log.error(msg);
  }
}
