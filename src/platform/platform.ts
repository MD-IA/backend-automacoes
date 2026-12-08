import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { RetryingHttpClient, type AttemptInfo } from '../http.js';
import { PainelClient, type ContaSource, type UserVerifier } from '../integrations/painel.js';
import { createLogger } from '../logger.js';
import type { HttpClient, Logger } from '../types.js';
import { DB } from './db.js';
import { Engine } from './engine.js';
import { discoverAutomations, Registry } from './registry.js';
import { purgeOlderThan, RunsStore, StateStore } from './stores.js';

export interface PlatformOptions {
  /** Caminho do arquivo SQLite (padrão: <DATA_DIR>/app.db). Use ':memory:' em testes. */
  dbPath?: string;
  /** Pasta das automações (padrão: src/automations ou dist/automations). */
  automationsDir?: string;
  /** Registro já pronto (testes); se informado, não descobre pastas. */
  registry?: Registry;
  /** Supabase do painel (padrão: PAINEL_SUPABASE_URL/PAINEL_SUPABASE_SERVICE_KEY). Testes passam um simulado. */
  painel?: (ContaSource & UserVerifier) | null;
  makeHttp?: (onAttempt: (a: AttemptInfo) => void) => HttpClient;
  log?: Logger;
  maxConcurrentRuns?: number;
  retentionDays?: number;
}

export interface Platform {
  db: DB;
  runs: RunsStore;
  state: StateStore;
  registry: Registry;
  engine: Engine;
  /** null = PAINEL_SUPABASE_* não configurado (as execuções falham ao buscar a conta e a API fica fechada). */
  painel: (ContaSource & UserVerifier) | null;
  retentionDays: number;
  /** Marca o que ficou pendurado como interrompido e liga a limpeza de logs. */
  start(): void;
  /** Para tudo com graça: termina o contato atual, espera os jobs e fecha o banco. */
  stop(): Promise<void>;
  purge(now?: number): ReturnType<typeof purgeOlderThan>;
}

export async function createPlatform(o: PlatformOptions = {}): Promise<Platform> {
  const log = o.log ?? createLogger({ app: 'automacoes' });
  const db = new DB(o.dbPath ?? join(config.dataDir, 'app.db'));
  const runs = new RunsStore(db);
  const state = new StateStore(db);
  const painel =
    o.painel !== undefined
      ? o.painel
      : config.painelSupabaseUrl && config.painelSupabaseServiceKey
        ? new PainelClient({ url: config.painelSupabaseUrl, serviceKey: config.painelSupabaseServiceKey })
        : null;

  const registry = o.registry ?? new Registry();
  if (!o.registry) {
    const dir = o.automationsDir ?? fileURLToPath(new URL('../automations', import.meta.url));
    for (const def of await discoverAutomations(dir)) registry.register(def);
  }

  const makeHttp = o.makeHttp ?? ((onAttempt) => new RetryingHttpClient({ maxRetries: config.http.maxRetries, baseMs: config.http.retryBaseMs, maxMs: config.http.retryMaxMs }, { onAttempt }));
  const engine = new Engine({ runs, state, painel: painel ?? undefined, registry, log, makeHttp, maxConcurrent: o.maxConcurrentRuns ?? config.maxConcurrentRuns });
  const retentionDays = o.retentionDays ?? config.retentionDays;
  let retentionTimer: NodeJS.Timeout | undefined;
  let firstPurge: NodeJS.Timeout | undefined;

  const platform: Platform = {
    db, runs, state, registry, engine, painel, retentionDays,
    purge: (now) => purgeOlderThan(db, runs, retentionDays, now),
    start() {
      const interrupted = runs.markInterrupted();
      if (interrupted) log.warn('Recuperação após reinício', { execucoesInterrompidas: interrupted });
      log.info('Automações carregadas', { automacoes: registry.list().map((a) => `${a.id}@${a.version}`) });
      const purge = () => {
        try {
          log.info('Limpeza de logs antigos', { diasDeRetencao: retentionDays, apagados: platform.purge() });
        } catch (e) {
          log.error('Falha na limpeza de logs', { erro: e instanceof Error ? e.message : String(e) });
        }
      };
      firstPurge = setTimeout(purge, 60_000);
      firstPurge.unref();
      retentionTimer = setInterval(purge, 6 * 3600_000);
      retentionTimer.unref();
    },
    async stop() {
      if (firstPurge) clearTimeout(firstPurge);
      if (retentionTimer) clearInterval(retentionTimer);
      await engine.shutdown();
      db.close();
    },
  };
  return platform;
}
