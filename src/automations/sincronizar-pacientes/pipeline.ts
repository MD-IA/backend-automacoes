import { buildContactPayload, type InfiniteCrmClient } from '../../integrations/infinitecrm.js';
import { HttpError } from '../../http.js';
import { maskContact } from '../../util/mask.js';
import type { Adapter, Contact, HttpClient, Logger, SkipReason, SyncReport } from '../../types.js';

/** Ganchos opcionais: a plataforma os usa para registrar etapas, o resultado de cada paciente e o progresso. */
export interface SyncObserver {
  step?<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Registro recebido do prontuário que foi descartado (sem telefone, sem nome…). */
  skipped?(item: { key: string; label: string; reason: SkipReason }): void;
  sent?(contact: Contact, outcome: { ok: true } | { ok: false; error: string }): void;
  progress?(done: number, total: number): void;
}

export const SKIP_TEXT: Record<SkipReason, string> = {
  sem_telefone: 'Descartado: paciente sem telefone',
  sem_nome: 'Descartado: paciente sem nome',
  sem_id: 'Descartado: registro sem id',
};

/** Identifica um registro bruto (qualquer prontuário) para o log: id e nome, quando existirem. */
export function describeRaw(raw: unknown): { key: string; label: string } {
  const p = (raw ?? {}) as Record<string, unknown>;
  const pick = (...names: string[]) => names.map((n) => p[n]).find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  return { key: String(pick('patient_id', 'id', 'cpf') ?? '(sem id)').trim(), label: String(pick('nome', 'full_name', 'nomeSocial', 'paciente') ?? '').trim() };
}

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
  /**
   * Modo amostra: busca em páginas pequenas e PARA ao juntar N contatos válidos e únicos;
   * só esses N são enviados (se não for dryRun). Gera a prévia mascarada no relatório.
   */
  sample?: number;
  /** Mostra nome/telefone/CPF sem máscara na prévia (uso local/CLI; nunca pelo webhook). */
  reveal?: boolean;
  /** Pausa entre contatos enviados ao CRM. */
  delayMs: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  observer?: SyncObserver;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const SAMPLE_MAX_BATCHES = 60; // no modo amostra não varre a clínica inteira atrás de N válidos
const MAX_BATCH_ENTRIES = 200;
const PREVIEW_SIZE = 5;

/**
 * Pipeline: busca (paginação do adapter) -> normaliza -> descarta inválidos -> deduplica -> upsert no CRM.
 * Como no workflow original, tudo é buscado ANTES de enviar: se o prontuário falhar no meio, nada vai ao CRM pela metade.
 */
export async function runSync(o: SyncOptions): Promise<SyncReport> {
  const started = Date.now();
  const { adapter, log } = o;
  const sleep = o.sleep ?? defaultSleep;
  const sample = o.sample && o.sample > 0 ? Math.floor(o.sample) : undefined;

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
    sample,
    batches: [],
    fieldsSeen: [],
    warnings: [],
    status: 'ok',
    durationMs: 0,
  };

  const step: <T>(name: string, fn: () => Promise<T>) => Promise<T> = o.observer?.step ?? ((_n, fn) => fn());

  // 1) Busca + normalização + deduplicação
  const unique = new Map<string, Contact>();
  const batches = adapter.fetchBatches({
    token: o.token,
    http: o.http,
    log,
    signal: o.signal,
    pageSize: sample ? Math.max(sample, 10) : undefined,
    onPartialFailure: (label, err) => {
      report.fetchFailures.push(label);
      log.warn('Falha ao buscar parte dos pacientes; seguindo com as demais', { parte: label, erro: describeError(err) });
    },
  });

  await step('Buscar pacientes no prontuário', async () => {
    fetching: for await (const batch of batches) {
      log.info('Lote recebido', { prontuario: adapter.id, lote: batch.label, registros: batch.records.length });
      if (report.batches.length < MAX_BATCH_ENTRIES) report.batches.push({ label: batch.label, records: batch.records.length });
      const first = batch.records[0];
      if (report.fieldsSeen.length === 0 && first && typeof first === 'object') report.fieldsSeen = Object.keys(first as object);

      for (const raw of batch.records) {
        report.fetched++;
        const result = adapter.normalize(raw);
        if ('skip' in result) {
          report.skipped[result.skip] = (report.skipped[result.skip] ?? 0) + 1;
          o.observer?.skipped?.({ ...describeRaw(raw), reason: result.skip });
          continue;
        }
        const key = adapter.dedupeKey(result.contact);
        if (unique.has(key)) {
          report.duplicates++;
          continue;
        }
        unique.set(key, result.contact);
        if (sample && unique.size >= sample) break fetching;
      }
      if (sample && report.batches.length >= SAMPLE_MAX_BATCHES) {
        report.warnings.push(`Amostra incompleta: ${SAMPLE_MAX_BATCHES} lotes lidos sem juntar ${sample} contatos válidos.`);
        break;
      }
    }
  });

  // Se nada veio e houve falha de busca, é problema (token inválido, API fora) — não "sucesso com zero".
  if (report.fetched === 0 && report.fetchFailures.length > 0) {
    throw new Error(`${adapter.label}: nenhuma busca teve sucesso (${report.fetchFailures.length} falhas). Verifique o token e a disponibilidade da API.`);
  }
  if (report.fetched === 0) report.warnings.push('A API respondeu, mas não retornou nenhum paciente.');
  if (report.fetched > 0 && unique.size === 0) {
    report.warnings.push(
      `${report.fetched} registros recebidos e nenhum válido (descartados: ${JSON.stringify(report.skipped)}). ` +
        `O formato da resposta pode ter mudado. Campos do 1º registro: ${report.fieldsSeen.join(', ') || '(nenhum)'}.`,
    );
  }

  report.toSync = unique.size;
  const list = [...unique.values()].slice(0, sample ?? Infinity);

  if (sample) {
    const shown = list.slice(0, PREVIEW_SIZE).map((c) => (o.reveal ? c : maskContact(c)));
    report.preview = { contacts: shown, crmPayload: shown[0] ? buildContactPayload(shown[0], adapter.crmOptions) : null };
  }
  log.info('Busca concluída', { fetched: report.fetched, toSync: report.toSync, duplicados: report.duplicates, descartados: report.skipped });

  // 2) Envio ao CRM
  if (!o.dryRun) {
    if (!o.crm) throw new Error('Cliente do CRM não informado');
    const crm = o.crm;
    await step('Enviar contatos ao CRM', async () => {
      for (let i = 0; i < list.length; i++) {
        if (o.signal?.aborted) {
          report.aborted = true;
          break;
        }
        const contact = list[i]!;
        try {
          await crm.upsert(contact, adapter.crmOptions, o.signal);
          report.synced++;
          o.observer?.sent?.(contact, { ok: true });
        } catch (e) {
          if (o.signal?.aborted) {
            report.aborted = true;
            break;
          }
          report.failed++;
          if (report.errorSamples.length < 10) report.errorSamples.push(`${contact.sourceId}: ${describeError(e)}`);
          o.observer?.sent?.(contact, { ok: false, error: describeError(e) });
        }
        o.observer?.progress?.(i + 1, list.length);
        if ((i + 1) % 100 === 0) log.info('Progresso', { enviados: i + 1, total: list.length, falhas: report.failed });
        if (i < list.length - 1) await sleep(o.delayMs);
      }
    });
  }

  report.durationMs = Date.now() - started;
  const suspicious = report.fetched > 0 && unique.size === 0;
  report.status = report.aborted ? 'aborted' : report.fetchFailures.length > 0 || report.failed > 0 || suspicious ? 'partial' : 'ok';
  const { preview: _omit, ...loggable } = report; // a prévia (mesmo mascarada) não vai para o log
  log.info('Sincronização finalizada', loggable);
  return report;
}

function describeError(e: unknown): string {
  if (e instanceof HttpError) return `HTTP ${e.status} ${e.bodySnippet.slice(0, 120)}`.trim();
  return e instanceof Error ? e.message : String(e);
}

export type { SkipReason };
