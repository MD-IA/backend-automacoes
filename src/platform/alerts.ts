import { statfsSync } from 'node:fs';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { Logger } from '../types.js';
import { nextFire } from './scheduler.js';
import type { InboxRow, InstancesStore, RunRow, RunsStore } from './stores.js';

export interface AlerterOptions {
  /** Webhook que recebe os alertas (Slack, Discord, Google Chat, Teams, ntfy...). Vazio = só log. */
  url?: string;
  log: Logger;
  /** Endereço público da interface, para os alertas trazerem link. */
  publicUrl?: string;
  /** Mesmo alerta (mesma chave) não se repete dentro desta janela. Padrão: 6 h. */
  dedupMs?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

/**
 * Alertas ativos: o servidor avisa quando algo dá errado em vez de esperar alguém abrir a interface.
 * O corpo `{ text, content }` é aceito por Slack/Google Chat/Teams (text) e Discord (content).
 * Nunca lança: alerta é best-effort e jamais derruba quem o chamou.
 */
export class Alerter {
  private readonly sent = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly o: AlerterOptions) {
    this.now = o.now ?? Date.now;
  }

  get enabled(): boolean {
    return !!this.o.url;
  }

  /** Envia (se não houver um igual recente). Devolve true se enviou ou tentou enviar. */
  notify(key: string, text: string): boolean {
    const now = this.now();
    const last = this.sent.get(key);
    if (last !== undefined && now - last < (this.o.dedupMs ?? 6 * 3600_000)) return false;
    this.sent.set(key, now);
    if (this.sent.size > 5000) for (const [k, t] of this.sent) if (now - t > (this.o.dedupMs ?? 6 * 3600_000)) this.sent.delete(k);
    this.o.log.warn(`ALERTA: ${text}`);
    if (!this.o.url) return true;
    const body = JSON.stringify({ text, content: text.slice(0, 1900) });
    (this.o.fetchImpl ?? fetch)(this.o.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(10_000), redirect: 'error' })
      .then((r) => {
        if (!r.ok) this.o.log.error('Webhook de alerta respondeu com erro', { status: r.status });
      })
      .catch((e) => this.o.log.error('Falha ao enviar alerta', { erro: e instanceof Error ? e.message : String(e) }));
    return true;
  }

  link(path: string): string {
    return this.o.publicUrl ? ` ${this.o.publicUrl.replace(/\/$/, '')}${path}` : '';
  }

  /** Fim de execução: avisa falha, interrupção e parcial com muitas falhas. */
  onRunFinished(run: RunRow): void {
    const who = run.instanceId ? `${run.automationId} / ${run.instanceId}` : run.automationId;
    const link = this.link(`/execucoes/${run.id}`);
    if (run.status === 'failed' || run.status === 'interrupted') {
      this.notify(`run:${run.instanceId ?? run.automationId}:${run.status}`, `❌ ${who}: execução ${run.status === 'failed' ? 'FALHOU' : 'foi INTERROMPIDA'}: ${truncate(run.error ?? 'sem detalhe', 400)}${link}`);
    } else if (run.status === 'partial') {
      const processed = run.itemsOk + run.itemsFailed;
      // 1 paciente com telefone inválido não é emergência; muitas falhas (ou nenhum sucesso) é
      if (run.itemsOk === 0 || (processed > 0 && run.itemsFailed / processed >= 0.05)) {
        this.notify(`run:${run.instanceId ?? run.automationId}:partial`, `⚠️ ${who}: execução terminou PARCIAL (${run.itemsFailed} falha(s), ${run.itemsOk} ok)${link}`);
      }
    }
  }

  /** Entrada da fila que esgotou as tentativas. */
  onInboxFailed(row: InboxRow, reason: string): void {
    this.notify(`inbox:${row.instanceId}`, `❌ Fila de entrada: o webhook nº ${row.id} da instância ${row.instanceId} falhou de vez: ${truncate(reason, 400)}${this.link('/entrada')}`);
  }
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export interface HealthWatchDeps {
  alerter: Alerter;
  instances: InstancesStore;
  runs: RunsStore;
  dataDir?: string;
  now?: () => number;
}

/**
 * Verificações periódicas (a cada minuto) do que nenhuma execução sozinha percebe:
 * agendamentos que pararam de dar certo, disco enchendo e event loop travado.
 */
export class HealthWatch {
  private readonly h: IntervalHistogram;

  constructor(private readonly d: HealthWatchDeps) {
    this.h = monitorEventLoopDelay({ resolution: 20 });
    this.h.enable();
  }

  stop(): void {
    this.h.disable();
  }

  /** Atraso do event loop (p99, ms) desde a última checagem. */
  loopDelayP99Ms(): number {
    return Math.round(this.h.percentile(99) / 1e6);
  }

  check(): void {
    const now = (this.d.now ?? Date.now)();
    const { alerter } = this.d;

    // 1) Instância agendada sem nenhum sucesso há mais de 2 períodos (+1 h de folga)
    for (const inst of this.d.instances.schedulable()) {
      try {
        const a = nextFire(inst.scheduleCron!, inst.scheduleTz, now);
        const period = nextFire(inst.scheduleCron!, inst.scheduleTz, a) - a;
        const grace = 2 * period + 3600_000;
        if (now - inst.updatedAt < grace) continue; // recém-criada/alterada: ainda não deu tempo
        const last = this.d.runs.lastSuccessAt(inst.id);
        if (last === undefined || now - last > grace) {
          const desde = last ? `desde ${new Date(last).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'nunca terminou bem';
          alerter.notify(`stale:${inst.id}`, `⏰ A instância agendada ${inst.id} (${inst.automationId}) não tem execução bem-sucedida ${desde}.${alerter.link(`/instancias/${inst.id}`)}`);
        }
      } catch {
        /* cron inválido já é relatado pelo agendador */
      }
    }

    // 2) Disco: SQLite com disco cheio = escritas falhando em tudo
    if (this.d.dataDir) {
      try {
        const st = statfsSync(this.d.dataDir);
        const free = st.bavail / st.blocks;
        if (st.blocks > 0 && free < 0.15) alerter.notify('disk', `💾 Disco com só ${(free * 100).toFixed(1)}% livre em ${this.d.dataDir} (${((st.bavail * st.bsize) / 1e9).toFixed(1)} GB). Reduza RETENTION_DAYS ou aumente o disco.`);
      } catch {
        /* ':memory:' ou sistema sem statfs */
      }
    }

    // 3) Event loop: p99 acima de 1 s = algo síncrono pesado travando webhooks e a interface
    const p99 = this.loopDelayP99Ms();
    if (p99 > 1000) alerter.notify('event-loop', `🐢 O servidor ficou travado por até ${p99} ms no último minuto (event loop). Webhooks e a interface responderam devagar.`);
    this.h.reset();
  }
}
