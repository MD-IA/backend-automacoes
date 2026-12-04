import { HttpError } from './http.js';
import type { InfiniteCrmClient } from './crm.js';
import type { Adapter, Contact, HttpClient, Logger, SkipReason, SyncReport } from './types.js';

export interface SyncOptions {
  adapter: Adapter;
  /** Token do prontuário (já sem espaços nas pontas). */
  token: string;
  http: HttpClient;
  /** Obrigatório quando dryRun = false. */
  crm?: InfiniteCrmClient;
  log: Logger;
  /** Busca e valida tudo, mas não envia nada ao CRM. */
  dryRun?: boolean;
  /** Envia só os N primeiros (útil no primeiro teste real). */
  maxContacts?: number;
  /** Pausa entre contatos enviados ao CRM. */
  delayMs: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Pipeline: busca (paginação do adapter) -> normaliza -> descarta inválidos -> deduplica -> upsert no CRM.
 * Como no workflow original, tudo é buscado ANTES de enviar: se o prontuário falhar no meio, nada vai ao CRM pela metade.
 */
export async function runSync(o: SyncOptions): Promise<SyncReport> {
  const started = Date.now();
  const { adapter, log } = o;
  const sleep = o.sleep ?? defaultSleep;

  const report: SyncReport = {
    prontuario: adapter.id,
    dryRun: !!o.dryRun,
    fetched: 0,
    skipped: {},
    duplicates: 0,
    toSync: 0,
    synced: 0,
    failed: 0,
    fetchFailures: [],
    errorSamples: [],
    aborted: false,
    status: 'ok',
    durationMs: 0,
  };

  // 1) Busca + normalização + deduplicação
  const unique = new Map<string, Contact>();
  const batches = adapter.fetchBatches({
    token: o.token,
    http: o.http,
    log,
    signal: o.signal,
    onPartialFailure: (label, err) => {
      report.fetchFailures.push(label);
      log.warn('Falha ao buscar parte dos pacientes; seguindo com as demais', { parte: label, erro: describeError(err) });
    },
  });

  for await (const batch of batches) {
    log.info('Lote recebido', { prontuario: adapter.id, lote: batch.label, registros: batch.records.length });
    for (const raw of batch.records) {
      report.fetched++;
      const result = adapter.normalize(raw);
      if ('skip' in result) {
        report.skipped[result.skip] = (report.skipped[result.skip] ?? 0) + 1;
        continue;
      }
      const key = adapter.dedupeKey(result.contact);
      if (unique.has(key)) {
        report.duplicates++;
        continue;
      }
      unique.set(key, result.contact);
    }
  }

  // Se nada veio e houve falha de busca, é problema (token inválido, API fora) — não "sucesso com zero".
  if (report.fetched === 0 && report.fetchFailures.length > 0) {
    throw new Error(`${adapter.label}: nenhuma busca teve sucesso (${report.fetchFailures.length} falhas). Verifique o token e a disponibilidade da API.`);
  }

  report.toSync = unique.size;
  log.info('Busca concluída', { fetched: report.fetched, toSync: report.toSync, duplicados: report.duplicates, descartados: report.skipped });

  // 2) Envio ao CRM
  if (!o.dryRun) {
    if (!o.crm) throw new Error('Cliente do CRM não informado');
    const list = [...unique.values()].slice(0, o.maxContacts ?? Infinity);
    for (let i = 0; i < list.length; i++) {
      if (o.signal?.aborted) {
        report.aborted = true;
        break;
      }
      const contact = list[i]!;
      try {
        await o.crm.upsert(contact, adapter.crmOptions, o.signal);
        report.synced++;
      } catch (e) {
        if (o.signal?.aborted) {
          report.aborted = true;
          break;
        }
        report.failed++;
        if (report.errorSamples.length < 10) report.errorSamples.push(`${contact.sourceId}: ${describeError(e)}`);
      }
      if ((i + 1) % 100 === 0) log.info('Progresso', { enviados: i + 1, total: list.length, falhas: report.failed });
      if (i < list.length - 1) await sleep(o.delayMs);
    }
  }

  report.durationMs = Date.now() - started;
  report.status = report.aborted ? 'aborted' : report.fetchFailures.length > 0 || report.failed > 0 ? 'partial' : 'ok';
  log.info('Sincronização finalizada', { ...report });
  return report;
}

function describeError(e: unknown): string {
  if (e instanceof HttpError) return `HTTP ${e.status} ${e.bodySnippet.slice(0, 120)}`.trim();
  return e instanceof Error ? e.message : String(e);
}

export type { SkipReason };
