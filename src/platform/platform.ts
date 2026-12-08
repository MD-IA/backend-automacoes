import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';
import { RetryingHttpClient, type AttemptInfo } from '../http.js';
import { createLogger } from '../logger.js';
import type { HttpClient, Logger } from '../types.js';
import { AuthService } from './auth.js';
import { deriveKey } from './crypto.js';
import { DB } from './db.js';
import { Engine } from './engine.js';
import { InboxWorker } from './inbox-worker.js';
import { discoverAutomations, Registry } from './registry.js';
import { Scheduler } from './scheduler.js';
import { ConnectionsStore, InboxStore, purgeOlderThan, RunsStore, SettingsStore, StateStore } from './stores.js';

export interface PlatformOptions {
  /** Caminho do arquivo SQLite (padrão: <DATA_DIR>/app.db). Use ':memory:' em testes. */
  dbPath?: string;
  /** Chave mestra das Conexões (padrão: APP_SECRET_KEY). */
  secretKey?: string;
  /** Pasta das automações (padrão: src/automations ou dist/automations). */
  automationsDir?: string;
  /** Registro já pronto (testes); se informado, não descobre pastas. */
  registry?: Registry;
  makeHttp?: (onAttempt: (a: AttemptInfo) => void) => HttpClient;
  log?: Logger;
  maxConcurrentRuns?: number;
  retentionDays?: number;
  schedulerTickMs?: number;
}

export interface Platform {
  db: DB;
  runs: RunsStore;
  /** Configuração de cada automação (liga/desliga, config, conexões, agendamento, token do webhook). */
  settings: SettingsStore;
  connections: ConnectionsStore;
  state: StateStore;
  inbox: InboxStore;
  auth: AuthService;
  registry: Registry;
  engine: Engine;
  scheduler: Scheduler;
  inboxWorker: InboxWorker;
  retentionDays: number;
  /** Recupera o que ficou pendurado, liga agendador, fila de entrada e limpeza de logs. */
  start(): void;
  /** Para tudo com graça: termina o contato atual, espera os jobs e fecha o banco. */
  stop(): Promise<void>;
  purge(now?: number): ReturnType<typeof purgeOlderThan>;
}

export async function createPlatform(o: PlatformOptions = {}): Promise<Platform> {
  const log = o.log ?? createLogger({ app: 'automacoes' });
  const db = new DB(o.dbPath ?? join(config.dataDir, 'app.db'));
  const secret = o.secretKey ?? config.appSecretKey;
  const runs = new RunsStore(db);
  const settings = new SettingsStore(db);
  const connections = new ConnectionsStore(db, secret ? deriveKey(secret) : null);
  const state = new StateStore(db);
  const inbox = new InboxStore(db);
  const auth = new AuthService(db);

  const registry = o.registry ?? new Registry();
  if (!o.registry) {
    const dir = o.automationsDir ?? fileURLToPath(new URL('../automations', import.meta.url));
    for (const def of await discoverAutomations(dir)) registry.register(def);
  }

  const makeHttp = o.makeHttp ?? ((onAttempt) => new RetryingHttpClient({ maxRetries: config.http.maxRetries, baseMs: config.http.retryBaseMs, maxMs: config.http.retryMaxMs }, { onAttempt }));
  const engine = new Engine({ runs, settings, connections, state, registry, log, makeHttp, maxConcurrent: o.maxConcurrentRuns ?? config.maxConcurrentRuns });
  const scheduler = new Scheduler({ settings, engine, registry, log, tickMs: o.schedulerTickMs });
  const inboxWorker = new InboxWorker({ inbox, settings, engine, registry, log });
  const retentionDays = o.retentionDays ?? config.retentionDays;
  let retentionTimer: NodeJS.Timeout | undefined;
  let firstPurge: NodeJS.Timeout | undefined;

  const platform: Platform = {
    db, runs, settings, connections, state, inbox, auth, registry, engine, scheduler, inboxWorker, retentionDays,
    purge: (now) => purgeOlderThan(db, runs, inbox, retentionDays, now),
    start() {
      const interrupted = runs.markInterrupted();
      const recovered = inbox.recoverProcessing();
      if (interrupted || recovered) log.warn('Recuperação após reinício', { execucoesInterrompidas: interrupted, entradasRecolocadasNaFila: recovered });
      for (const def of registry.list()) settings.ensure(def.id); // toda automação ganha configuração e webhook assim que existe
      log.info('Automações carregadas', { automacoes: registry.list().map((a) => `${a.id}@${a.version}`) });
      scheduler.start();
      inboxWorker.start();
      const purge = () => {
        try {
          const r = platform.purge();
          auth.purgeExpired();
          log.info('Limpeza de logs antigos', { diasDeRetencao: retentionDays, apagados: r });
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
      scheduler.stop();
      await engine.shutdown();
      await inboxWorker.stop();
      db.close();
    },
  };
  return platform;
}
