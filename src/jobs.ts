import { randomUUID, createHash } from 'node:crypto';
import { getAdapter } from './integrations/prontuarios/index.js';
import { lookupCompanyName } from './integrations/painel-supabase.js';
import { config } from './config.js';
import { InfiniteCrmClient } from './integrations/infinitecrm.js';
import { RetryingHttpClient } from './http.js';
import { runSync } from './automations/sincronizar-pacientes/pipeline.js';
import type { HttpClient, Logger, ProntuarioId, SyncReport } from './types.js';

export interface JobRequest {
  prontuario: ProntuarioId;
  /** Token da API do prontuário. */
  apiToken: string;
  /** Token do InfiniteCRM da clínica. */
  crmToken: string;
  contaId?: string;
  automationId?: string;
  /** Teste: busca e envia só N contatos válidos (1–100). */
  sample?: number;
  /** Teste: não envia nada ao CRM. */
  dryRun?: boolean;
}

export interface Job {
  id: string;
  prontuario: ProntuarioId;
  contaId?: string;
  automationId?: string;
  sample?: number;
  dryRun?: boolean;
  status: 'running' | 'ok' | 'partial' | 'aborted' | 'failed';
  startedAt: string;
  finishedAt?: string;
  report?: SyncReport;
  error?: string;
}

export class JobConflictError extends Error {
  constructor(public readonly jobId: string) {
    super('Já existe uma sincronização em andamento para esta clínica/prontuário');
  }
}

const MAX_KEPT_JOBS = 200;

/** Executa sincronizações em background, uma por clínica+prontuário por vez, e guarda o resultado em memória. */
export class JobRunner {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Map<string, string>(); // lockKey -> jobId
  private readonly pending = new Set<Promise<void>>();
  private readonly abort = new AbortController();

  constructor(
    private readonly log: Logger,
    private readonly makeHttp: () => HttpClient = () => new RetryingHttpClient({ maxRetries: config.http.maxRetries, baseMs: config.http.retryBaseMs, maxMs: config.http.retryMaxMs }),
    private readonly delayMs: number = config.crmDelayMs,
  ) {}

  start(req: JobRequest): Job {
    const lockKey = `${req.prontuario}:${req.contaId || createHash('sha256').update(req.crmToken).digest('hex').slice(0, 16)}`;
    const existing = this.running.get(lockKey);
    if (existing) throw new JobConflictError(existing);

    const job: Job = {
      id: randomUUID(),
      prontuario: req.prontuario,
      contaId: req.contaId,
      automationId: req.automationId,
      sample: req.sample,
      dryRun: req.dryRun,
      status: 'running',
      startedAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    this.running.set(lockKey, job.id);
    this.trim();

    const p = this.execute(job, req).finally(() => {
      this.running.delete(lockKey);
      this.pending.delete(p);
    });
    this.pending.add(p);
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /** Para de enviar após o contato atual e espera os jobs encerrarem (shutdown gracioso). */
  async shutdown(timeoutMs = 25_000): Promise<void> {
    this.abort.abort();
    await Promise.race([Promise.allSettled([...this.pending]), new Promise((r) => setTimeout(r, timeoutMs))]);
  }

  private async execute(job: Job, req: JobRequest): Promise<void> {
    const log = this.log.child({ job: job.id, prontuario: req.prontuario, conta: req.contaId, automacao: req.automationId, ...(req.sample ? { teste: true, amostra: req.sample, dryRun: !!req.dryRun } : {}) });
    try {
      const empresa = req.contaId ? await lookupCompanyName(req.contaId, config.supabaseUrl, config.supabaseServiceKey) : undefined;
      if (empresa) log.info('Iniciando sincronização', { empresa });
      else log.info('Iniciando sincronização');

      const http = this.makeHttp();
      const report = await runSync({
        adapter: getAdapter(req.prontuario),
        token: req.apiToken,
        http,
        crm: req.dryRun ? undefined : new InfiniteCrmClient({ baseUrl: config.crmBaseUrl, token: req.crmToken, http }),
        log,
        sample: req.sample,
        dryRun: req.dryRun,
        delayMs: this.delayMs,
        signal: this.abort.signal,
      });
      job.report = report;
      job.status = report.status;
    } catch (e) {
      job.status = 'failed';
      job.error = e instanceof Error ? e.message : String(e);
      log.error('Sincronização falhou', { erro: job.error });
    } finally {
      job.finishedAt = new Date().toISOString();
    }
  }

  private trim() {
    if (this.jobs.size <= MAX_KEPT_JOBS) return;
    for (const [id, j] of this.jobs) {
      if (j.status !== 'running') this.jobs.delete(id);
      if (this.jobs.size <= MAX_KEPT_JOBS) break;
    }
  }
}
