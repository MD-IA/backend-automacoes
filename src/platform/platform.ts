import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, isServiceRoleKey as isServiceRoleKeyLazy } from '../config.js';
import { RetryingHttpClient, type AttemptInfo } from '../http.js';
import { createLogger } from '../logger.js';
import type { HttpClient, Logger } from '../types.js';
import { AuthService } from './auth.js';
import { Alerter, HealthWatch } from './alerts.js';
import { Keyring } from './crypto.js';
import { DB } from './db.js';
import { Engine } from './engine.js';
import { InboxWorker } from './inbox-worker.js';
import { discoverAutomations, Registry } from './registry.js';
import { Scheduler } from './scheduler.js';
import { AuditStore, ConnectionsStore, EffectsStore, FingerprintStore, InboxStore, InstancesStore, purgeOlderThan, purgeOlderThanAsync, RunsStore, StateStore } from './stores.js';

export interface PlatformOptions {
  /** Caminho do arquivo SQLite (padrão: <DATA_DIR>/app.db). Use ':memory:' em testes. */
  dbPath?: string;
  /** Chave mestra das Conexões (padrão: APP_SECRET_KEY). */
  secretKey?: string;
  /** Chaves antigas, só para leitura durante a rotação (padrão: APP_SECRET_KEY_PREVIOUS). */
  previousSecretKeys?: string[];
  /** Alertas (padrão: ALERT_WEBHOOK_URL). */
  alerter?: Alerter;
  /** Intervalo do laço de manutenção (órfãs, alertas, healthcheck). Padrão: 60 s. */
  maintenanceMs?: number;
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
  instances: InstancesStore;
  connections: ConnectionsStore;
  state: StateStore;
  inbox: InboxStore;
  fingerprints: FingerprintStore;
  effects: EffectsStore;
  audit: AuditStore;
  alerter: Alerter;
  keyring: Keyring | null;
  auth: AuthService;
  registry: Registry;
  engine: Engine;
  scheduler: Scheduler;
  inboxWorker: InboxWorker;
  retentionDays: number;
  /** Recupera o que ficou pendurado, liga agendador, fila de entrada e limpeza de logs. */
  start(): void;
  /** Uma rodada do laço de manutenção (exposta para testes). */
  maintain(now?: number): void;
  /** Saúde para o /health/ready: banco aceita escrita e o agendador está girando. */
  readiness(now?: number): { ok: boolean; db: boolean; schedulerLagMs: number; activeRuns: number; eventLoopP99Ms: number };
  /** Para tudo com graça: termina o contato atual, espera os jobs e fecha o banco. */
  stop(): Promise<void>;
  purge(now?: number): ReturnType<typeof purgeOlderThan>;
}

export async function createPlatform(o: PlatformOptions = {}): Promise<Platform> {
  const log = o.log ?? createLogger({ app: 'automacoes' });
  const db = new DB(o.dbPath ?? join(config.dataDir, 'app.db'));
  const secret = o.secretKey ?? config.appSecretKey;
  const keyring = secret ? Keyring.fromSecrets(secret, o.previousSecretKeys ?? config.appSecretKeyPrevious) : null;
  const runs = new RunsStore(db);
  const instances = new InstancesStore(db);
  const connections = new ConnectionsStore(db, keyring);
  const state = new StateStore(db);
  const inbox = new InboxStore(db);
  const fingerprints = new FingerprintStore(db);
  const effects = new EffectsStore(db);
  const audit = new AuditStore(db);
  const auth = new AuthService(db, keyring);
  const alerter = o.alerter ?? new Alerter({ url: config.alertWebhookUrl, publicUrl: config.publicUrl, log });

  const registry = o.registry ?? new Registry();
  if (!o.registry) {
    const dir = o.automationsDir ?? fileURLToPath(new URL('../automations', import.meta.url));
    for (const def of await discoverAutomations(dir)) registry.register(def);
  }

  const makeHttp = o.makeHttp ?? ((onAttempt) => new RetryingHttpClient({ maxRetries: config.http.maxRetries, baseMs: config.http.retryBaseMs, maxMs: config.http.retryMaxMs }, { onAttempt }));
  const engine = new Engine({
    runs, instances, connections, state, fingerprints, effects, registry, log, makeHttp,
    maxConcurrent: o.maxConcurrentRuns ?? config.maxConcurrentRuns,
    onFinish: (run) => alerter.onRunFinished(run),
  });
  const scheduler = new Scheduler({ instances, engine, registry, log, tickMs: o.schedulerTickMs });
  const inboxWorker = new InboxWorker({ inbox, instances, engine, registry, log, onExhausted: (row, reason) => alerter.onInboxFailed(row, reason) });
  const retentionDays = o.retentionDays ?? config.retentionDays;
  const health = new HealthWatch({ alerter, instances, runs, dataDir: o.dbPath === ':memory:' ? undefined : config.dataDir });
  const timers: NodeJS.Timeout[] = [];
  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

  let purging = false;
  const purge = async () => {
    if (purging) return;
    purging = true;
    try {
      const now = Date.now();
      const r = await purgeOlderThanAsync(db, runs, inbox, retentionDays, now);
      const fp = fingerprints.purge(now - 180 * 86_400_000); // pacientes que sumiram do prontuário há meses
      const au = audit.purge(now - config.auditRetentionDays * 86_400_000);
      auth.purgeExpired();
      db.optimize();
      log.info('Limpeza de logs antigos', { diasDeRetencao: retentionDays, apagados: { ...r, memoriaDeEnvios: fp, auditoria: au } });
    } catch (e) {
      log.error('Falha na limpeza de logs', { erro: errMsg(e) });
    } finally {
      purging = false;
    }
  };

  const platform: Platform = {
    db, runs, instances, connections, state, inbox, fingerprints, effects, audit, alerter, keyring, auth, registry, engine, scheduler, inboxWorker, retentionDays,
    purge: (now) => purgeOlderThan(db, runs, inbox, retentionDays, now),
    start() {
      // Só marca como interrompidas as execuções cujo dono morreu: outra réplica viva (ou o `ctl run`) continua
      const interrupted = runs.markInterrupted(Date.now(), engine.isOwnerAlive);
      const recovered = inbox.recoverProcessing();
      if (interrupted || recovered) log.warn('Recuperação após reinício', { execucoesInterrompidas: interrupted, entradasRecolocadasNaFila: recovered });
      if (keyring && connections.pendingRotation() > 0) log.warn('Há Conexões cifradas com uma chave antiga: rode "ctl key:rotate"', { pendentes: connections.pendingRotation() });
      if (config.supabaseKey && isServiceRoleKeyLazy(config.supabaseKey))
        log.warn('SUPABASE_KEY é uma chave service_role (acesso TOTAL ao banco do Painel). Para só ler o nome da empresa, use uma chave restrita.');
      log.info('Automações carregadas', { automacoes: registry.list().map((a) => `${a.id}@${a.version}`) });
      scheduler.start();
      inboxWorker.start();
      const every = (ms: number, fn: () => void) => {
        const t = setInterval(fn, ms);
        t.unref();
        timers.push(t);
      };
      const once = (ms: number, fn: () => void) => {
        const t = setTimeout(fn, ms);
        t.unref();
        timers.push(t);
      };
      once(60_000, () => void purge());
      every(6 * 3600_000, () => void purge());
      every(o.maintenanceMs ?? 60_000, () => platform.maintain());
    },
    maintain(now = Date.now()) {
      // 1) Execuções órfãs: o processo dono parou de bater (ex.: `ctl run` morto com kill -9)
      try {
        const n = runs.markInterrupted(now, engine.isOwnerAlive, 'o processo que a executava parou de responder');
        if (n) log.warn('Execuções órfãs marcadas como interrompidas', { quantidade: n });
      } catch (e) {
        log.error('Falha ao recolher execuções órfãs', { erro: errMsg(e) });
      }
      // 2) Alertas que dependem do tempo (agendamentos parados, disco, event loop)
      try {
        health.check();
      } catch (e) {
        log.error('Falha nas verificações de saúde', { erro: errMsg(e) });
      }
      // 3) "Estou vivo" para o monitor externo: só se o servidor está realmente saudável
      if (config.healthcheckPingUrl) {
        const r = platform.readiness(now);
        const url = r.ok ? config.healthcheckPingUrl : `${config.healthcheckPingUrl.replace(/\/$/, '')}/fail`;
        fetch(url, { method: 'POST', body: JSON.stringify(r), signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      }
    },
    readiness(now = Date.now()) {
      let dbOk = true;
      try {
        state.set('__platform', 'health', now, now); // prova que o banco aceita ESCRITA (disco cheio/travado falha aqui)
      } catch {
        dbOk = false;
      }
      const lag = Math.max(0, now - scheduler.lastTickAt);
      const tick = o.schedulerTickMs ?? 15_000;
      return { ok: dbOk && lag < tick * 4 + 30_000, db: dbOk, schedulerLagMs: lag, activeRuns: engine.activeRuns(), eventLoopP99Ms: health.loopDelayP99Ms() };
    },
    async stop() {
      for (const t of timers) clearTimeout(t);
      scheduler.stop();
      health.stop();
      await engine.shutdown();
      await inboxWorker.stop();
      db.close();
    },
  };
  return platform;
}
