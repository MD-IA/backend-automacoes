import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { AttemptInfo } from '../http.js';
import type { HttpClient, Logger } from '../types.js';
import { ValidationError, type AutomationDef, type Level, type RunContext, type RunResult } from './automation.js';
import { Redactor } from './redact.js';
import type { Registry } from './registry.js';
import type { ConnectionFull, ConnectionsStore, EffectsStore, EventKind, FingerprintStore, Instance, InstancesStore, ItemStatus, RunRow, RunsStore, RunStatus, StateStore, TriggerType } from './stores.js';

export { ValidationError };

export class ConflictError extends Error {
  constructor(public readonly runId: string) {
    super('Já existe uma execução em andamento para esta chave de concorrência');
    this.name = 'ConflictError';
  }
}

/** O servidor está desligando: quem chamou deve tentar de novo em instantes (HTTP 503). */
export class ShuttingDownError extends Error {
  constructor() {
    super('Servidor encerrando (reinício): tente de novo em alguns segundos');
    this.name = 'ShuttingDownError';
  }
}

export interface StartRequest {
  automationId: string;
  instanceId?: string;
  scope?: string;
  trigger: TriggerType;
  input?: unknown;
  parentRunId?: string;
}

export interface StartResult {
  run: RunRow;
  /** Resolve com a execução já finalizada (NUNCA rejeita, nem se o banco falhar). */
  done: Promise<RunRow>;
}

export interface EngineDeps {
  runs: RunsStore;
  instances: InstancesStore;
  connections: ConnectionsStore;
  state: StateStore;
  fingerprints?: FingerprintStore;
  effects?: EffectsStore;
  registry: Registry;
  log: Logger;
  /** Cria o cliente HTTP; `onAttempt` recebe cada tentativa para entrar no log da execução. */
  makeHttp: (onAttempt: (a: AttemptInfo) => void) => HttpClient;
  /** Máximo de execuções ao mesmo tempo (o resto espera na fila). */
  maxConcurrent: number;
  /** Chamado quando uma execução termina (alertas). Erros aqui nunca afetam a execução. */
  onFinish?: (run: RunRow) => void;
  /** Intervalo do batimento ("estou vivo") gravado no banco. */
  heartbeatMs?: number;
  /** Sem batimento por este tempo, a execução é considerada órfã (o processo dono morreu). */
  staleMs?: number;
}

type AbortReason = 'cancel' | 'timeout' | 'shutdown';
interface Lock {
  promise: Promise<void>;
  runId: string;
}
interface Runtime {
  ac: AbortController;
  reason?: AbortReason;
}
class AbortedError extends Error {
  constructor(public readonly reason: AbortReason) {
    super(`Execução abortada (${reason})`);
  }
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const issues = (e: { issues: Array<{ path: PropertyKey[]; message: string }> }): string =>
  e.issues.map((i) => (i.path.length ? `${i.path.map(String).join('.')}: ` : '') + i.message).join('; ');

export const DEFAULT_STALE_MS = 90_000;
const DEFAULT_HEARTBEAT_MS = 10_000;
/** Depois de abortar, avisa no log se a automação não parar em até este tempo. */
const STUBBORN_WARN_MS = 30_000;

/** Identifica o processo dono das execuções: máquina/container + pid + sufixo aleatório (pid pode se repetir após reinício). */
export const makeOwnerId = (): string => `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

function pidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'; // existe, mas é de outro usuário
  }
}

/**
 * O dono de uma execução ainda está vivo? Sem batimento recente: não. Na MESMA máquina/container dá para ter certeza
 * pelo pid (um processo anterior que caiu é detectado na hora, sem esperar o batimento envelhecer).
 */
export function ownerAlive(owner: string | null, heartbeatAt: number | null, opts: { self?: string; now?: number; staleMs?: number } = {}): boolean {
  if (!owner || heartbeatAt === null) return false;
  if (opts.self && owner === opts.self) return true;
  const [host, pidText] = owner.split(':');
  const pid = Number(pidText);
  if (host === hostname() && Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) return false; // mesmo pid, outro sufixo: é um processo anterior a este
    if (!pidRunning(pid)) return false;
  }
  return (opts.now ?? Date.now()) - heartbeatAt < (opts.staleMs ?? DEFAULT_STALE_MS);
}

/**
 * Motor de execução: valida a entrada, impõe concorrência por chave (inclusive entre processos, via banco),
 * limita execuções simultâneas, aplica timeout/cancelamento e grava TUDO (eventos, itens, status) para consulta posterior.
 */
export class Engine {
  /** Identidade deste processo nas execuções (coluna runs.owner). */
  readonly owner = makeOwnerId();
  private readonly locks = new Map<string, Lock>();
  private readonly runtimes = new Map<string, Runtime>();
  private readonly slotWaiters: Array<() => void> = [];
  private readonly pending = new Set<Promise<unknown>>();
  private activeSlots = 0;
  private closing = false;
  private heartbeatTimer?: NodeJS.Timeout;

  constructor(private readonly d: EngineDeps) {}

  /** O dono desta execução está vivo? (considera este processo e os demais) */
  isOwnerAlive = (owner: string | null, heartbeatAt: number | null): boolean =>
    ownerAlive(owner, heartbeatAt, { self: this.owner, staleMs: this.d.staleMs ?? DEFAULT_STALE_MS });

  /** Inicia uma execução. Lança ValidationError (entrada/config inválida), ConflictError (já em andamento) ou ShuttingDownError. */
  start(req: StartRequest): StartResult {
    if (this.closing) throw new ShuttingDownError();
    const def = this.d.registry.get(req.automationId);
    if (!def) throw new ValidationError(`Automação "${req.automationId}" não existe`);

    let instance: Instance | undefined;
    if (req.instanceId) {
      instance = this.d.instances.get(req.instanceId);
      if (!instance) throw new ValidationError(`Instância "${req.instanceId}" não existe`);
      if (instance.automationId !== def.id) throw new ValidationError(`Instância "${instance.id}" pertence a outra automação`);
    }

    const redactor = new Redactor();
    const rawInput = (req.input && typeof req.input === 'object' ? req.input : {}) as Record<string, unknown>;
    for (const k of def.secretInputs ?? []) redactor.add(rawInput[k]);

    let config: unknown = instance?.config ?? {};
    if (def.config) {
      const r = def.config.safeParse(config);
      if (!r.success) throw new ValidationError(`Configuração da instância inválida: ${issues(r.error)}`);
      config = r.data;
    }
    let input: unknown = req.input ?? {};
    if (def.input) {
      const r = def.input.safeParse(input);
      if (!r.success) throw new ValidationError(issues(r.error));
      input = r.data;
    }

    const scope = instance?.scope ?? req.scope ?? def.scopeOf?.(input, config) ?? undefined;
    const lockKey = def.concurrency ? `${def.id}:${def.concurrency.key({ input, config, instanceId: instance?.id, scope })}` : undefined;
    const prev = lockKey ? this.locks.get(lockKey) : undefined;
    if (prev && (def.concurrency?.onConflict ?? 'reject') === 'reject') throw new ConflictError(prev.runId);

    const id = randomUUID();
    // Trava entre PROCESSOS (ex.: `ctl run` em paralelo ao servidor): checagem + criação numa só transação
    const created = this.d.runs.createExclusive(
      { id, automationId: def.id, automationVersion: def.version, instanceId: instance?.id, scope, trigger: req.trigger, input: redactor.deep(input), parentRunId: req.parentRunId, concurrencyKey: lockKey, owner: this.owner },
      this.isOwnerAlive,
    );
    if (created.conflictWith) throw new ConflictError(created.conflictWith);

    let release!: () => void;
    const myTurn = new Promise<void>((r) => (release = r));
    if (lockKey) this.locks.set(lockKey, { promise: myTurn, runId: id });
    this.runtimes.set(id, { ac: new AbortController() });
    this.ensureHeartbeat();

    const done = this.execute({ id, def, instance, input, config, scope, trigger: req.trigger, redactor, prev, release, lockKey }).catch((e) => {
      // Último recurso: nada aqui pode virar rejeição solta (derrubaria o processo inteiro)
      this.d.log.error('Falha interna ao finalizar a execução', { run: id, erro: errMsg(e) });
      return this.safeGet(id) ?? this.fallbackRow(id, def, req, scope, errMsg(e));
    });
    this.track(done);
    return { run: this.safeGet(id) ?? this.fallbackRow(id, def, req, scope), done };
  }

  /** Registra uma execução que NÃO chegou a rodar (ex.: agendamento pulado porque a anterior ainda roda). */
  record(req: StartRequest, status: Extract<RunStatus, 'ignored' | 'failed'>, message: string): RunRow {
    const def = this.d.registry.get(req.automationId);
    const id = randomUUID();
    const scope = req.scope ?? (req.instanceId ? this.d.instances.get(req.instanceId)?.scope ?? undefined : undefined);
    this.d.runs.create({ id, automationId: req.automationId, automationVersion: def?.version, instanceId: req.instanceId, scope, trigger: req.trigger, status });
    this.d.runs.addEvent({ runId: id, level: status === 'failed' ? 'error' : 'warn', kind: 'system', message });
    this.d.runs.finish(id, { status, error: status === 'failed' ? message : undefined, summary: { motivo: message }, itemsOk: 0, itemsFailed: 0, itemsSkipped: 0 });
    const row = this.d.runs.get(id)!;
    this.notifyFinish(row);
    return row;
  }

  /** Cancela uma execução DESTE processo. Para execuções de outro processo, use requestCancel. */
  cancel(runId: string): boolean {
    const rt = this.runtimes.get(runId);
    if (!rt || rt.ac.signal.aborted) return false;
    rt.reason = 'cancel';
    rt.ac.abort();
    return true;
  }

  /** Cancela onde quer que a execução esteja: aqui na hora; em outro processo, no próximo batimento dele (≤ 10 s). */
  requestCancel(runId: string): 'local' | 'remote' | false {
    if (this.cancel(runId)) return 'local';
    return this.d.runs.requestCancel(runId) ? 'remote' : false;
  }

  isRunning(runId: string): boolean {
    return this.runtimes.has(runId);
  }

  activeRuns(): number {
    return this.runtimes.size;
  }

  /**
   * Desligamento: pede para parar e espera até `timeoutMs` (inclusive automações que demoram a obedecer).
   * O que não terminar vira "interrompido" no próximo boot.
   */
  /**
   * Desligamento: recusa novas execuções, dá `graceMs` para as que estão perto do fim terminarem sozinhas,
   * aborta o resto e espera até `timeoutMs` no total. Interromper é barato: a sincronização retoma de onde parou.
   */
  async shutdown(timeoutMs = 25_000, graceMs = 5_000): Promise<void> {
    this.closing = true;
    const settled = Promise.allSettled([...this.pending]);
    if (this.pending.size && graceMs > 0) await Promise.race([settled, new Promise((r) => setTimeout(r, Math.min(graceMs, timeoutMs)).unref())]);
    for (const rt of this.runtimes.values()) {
      rt.reason ??= 'shutdown';
      rt.ac.abort();
    }
    await Promise.race([Promise.allSettled([...this.pending]), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
  }

  // ───────────────────────────── execução ─────────────────────────────

  private track(p: Promise<unknown>): void {
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p)).catch(() => undefined);
  }

  private safeGet(id: string): RunRow | undefined {
    try {
      return this.d.runs.get(id);
    } catch {
      return undefined;
    }
  }

  private fallbackRow(id: string, def: AutomationDef, req: StartRequest, scope: string | undefined, error?: string): RunRow {
    const now = Date.now();
    return {
      id, automationId: def.id, automationVersion: def.version, instanceId: req.instanceId ?? null, scope: scope ?? null, trigger: req.trigger,
      status: error ? 'failed' : 'queued', input: null, summary: null, error: error ?? null, progress: null, itemsOk: 0, itemsFailed: 0, itemsSkipped: 0,
      parentRunId: req.parentRunId ?? null, createdAt: now, startedAt: null, finishedAt: error ? now : null,
    };
  }

  private notifyFinish(row: RunRow): void {
    try {
      this.d.onFinish?.(row);
    } catch (e) {
      this.d.log.warn('Falha no aviso de fim de execução', { erro: errMsg(e) });
    }
  }

  /** Batimento: mantém as execuções deste processo "vivas" no banco e atende pedidos de cancelamento vindos de fora. */
  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => this.beat(), this.d.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
    this.heartbeatTimer.unref();
  }

  /** Um ciclo do batimento (público para testes). */
  beat(now = Date.now()): void {
    try {
      this.d.runs.heartbeat(this.owner, now);
      for (const id of this.d.runs.cancelRequested(this.owner)) if (this.cancel(id)) this.d.log.info('Cancelamento pedido de fora atendido', { run: id });
    } catch (e) {
      this.d.log.warn('Falha no batimento das execuções', { erro: errMsg(e) });
    }
    if (this.runtimes.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private async execute(p: {
    id: string;
    def: AutomationDef;
    instance?: Instance;
    input: unknown;
    config: unknown;
    scope?: string;
    trigger: TriggerType;
    redactor: Redactor;
    prev?: Lock;
    release: () => void;
    lockKey?: string;
  }): Promise<RunRow> {
    const { id, def, instance, redactor } = p;
    const rt = this.runtimes.get(id)!;
    const counters = { ok: 0, failed: 0, skipped: 0 };
    const log = this.d.log.child({ run: id, automation: def.id, scope: p.scope });
    const w = this.writer(id, redactor, log);
    let slot = false;
    let timer: NodeJS.Timeout | undefined;
    let status: RunStatus = 'ok';
    let error: string | undefined;
    let summary: unknown;
    let work: Promise<unknown> | undefined;
    let settled = false;

    try {
      if (p.prev) {
        w.event('info', 'system', 'Na fila: aguardando a execução anterior com a mesma chave de concorrência');
        await Promise.race([p.prev.promise, aborted(rt.ac.signal, rt)]);
      }
      if (this.activeSlots >= this.d.maxConcurrent) w.event('info', 'system', 'Na fila: limite de execuções simultâneas atingido');
      const acquiring = this.acquireSlot();
      try {
        await Promise.race([acquiring, aborted(rt.ac.signal, rt)]);
      } catch (e) {
        void acquiring.then(() => this.releaseSlot()); // abortou na fila: devolve a vaga que chegar depois
        throw e;
      }
      slot = true;
      rt.ac.signal.throwIfAborted();

      this.d.runs.setRunning(id);
      w.event('info', 'system', `Execução iniciada (gatilho: ${p.trigger}${instance ? `, instância: ${instance.id}` : ''})`);
      if (def.timeoutMs) {
        timer = setTimeout(() => {
          rt.reason ??= 'timeout';
          rt.ac.abort();
        }, def.timeoutMs); // cancelado no finally; não usa unref para não "sumir" com o timeout
      }

      const ctx = this.buildContext({ ...p, def, rt, counters, w });
      work = Promise.resolve().then(() => def.run(ctx));
      // registrado ANTES da corrida: quando a automação termina, `settled` vira true antes de a corrida resolver
      work.then(
        () => void (settled = true),
        () => void (settled = true),
      );
      const result = (await Promise.race([work, aborted(rt.ac.signal, rt)])) as RunResult | void;
      status = result?.status ?? 'ok';
      summary = result?.summary;
      if (status === 'failed') {
        error = redactor.text(result?.error ?? 'A automação terminou com falha');
        w.event('error', 'system', `Falhou: ${error}`);
      }
    } catch (e) {
      if (e instanceof AbortedError || rt.ac.signal.aborted) {
        const reason = (e instanceof AbortedError ? e.reason : rt.reason) ?? 'cancel';
        status = reason === 'timeout' ? 'failed' : reason === 'shutdown' ? 'interrupted' : 'cancelled';
        error = reason === 'timeout' ? `Tempo limite excedido (${Math.round((def.timeoutMs ?? 0) / 1000)}s)` : reason === 'shutdown' ? 'Servidor encerrado durante a execução' : 'Cancelada';
        w.event(status === 'failed' ? 'error' : 'warn', 'system', error);
      } else {
        status = 'failed';
        error = redactor.text(errMsg(e));
        w.event('error', 'system', `Falhou: ${error}`, { stack: e instanceof Error ? e.stack?.split('\n').slice(0, 8).join('\n') : undefined });
      }
    } finally {
      if (timer) clearTimeout(timer);
      w.close();
      try {
        this.d.runs.finish(id, { status, error, summary: summary === undefined ? undefined : redactor.deep(summary), itemsOk: counters.ok, itemsFailed: counters.failed, itemsSkipped: counters.skipped });
      } catch (e) {
        // banco indisponível (disco cheio…): registra e segue; o boot seguinte marca como "interrompida"
        log.error('Não foi possível gravar o fim da execução', { erro: errMsg(e) });
      }
      log.info(`Execução finalizada: ${status}`, { status, erro: error });

      // Trava, vaga e "está rodando" só são liberados quando o código da automação REALMENTE termina.
      // Se ela ignorou o cancelamento/timeout, ninguém com a mesma chave começa enquanto ela ainda age.
      const cleanup = () => {
        if (slot) this.releaseSlot();
        this.runtimes.delete(id);
        if (p.lockKey && this.locks.get(p.lockKey)?.runId === id) this.locks.delete(p.lockKey);
        p.release();
      };
      if (!work || settled) cleanup();
      else {
        const warn = setTimeout(() => log.warn(`A automação ainda não parou ${STUBBORN_WARN_MS / 1000}s depois de cancelada/expirada; a trava da execução continua presa até ela terminar`), STUBBORN_WARN_MS);
        warn.unref();
        const settling = work.then(
          () => undefined,
          () => undefined,
        ).finally(() => {
          clearTimeout(warn);
          cleanup();
        });
        this.track(settling);
      }
    }
    const row = this.safeGet(id) ?? this.fallbackRow(id, def, { automationId: def.id, trigger: p.trigger, instanceId: instance?.id }, p.scope, error);
    this.notifyFinish(row);
    return row;
  }

  private acquireSlot(): Promise<void> {
    if (this.activeSlots < this.d.maxConcurrent) {
      this.activeSlots++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.slotWaiters.push(() => resolve())); // a vaga é repassada em releaseSlot
  }

  private releaseSlot(): void {
    const next = this.slotWaiters.shift();
    if (next) next();
    else this.activeSlots--;
  }

  /** Escreve eventos da execução: censura segredos, nunca derruba a automação e para após o fim. */
  private writer(runId: string, redactor: Redactor, log: Logger) {
    let closed = false;
    const steps: string[] = [];
    return {
      steps,
      close: () => void (closed = true),
      event: (level: Level, kind: EventKind, message: string, data?: unknown) => {
        if (closed) return;
        try {
          const msg = redactor.text(message);
          this.d.runs.addEvent({ runId, level, kind, step: steps[steps.length - 1], message: msg, data: data === undefined ? undefined : redactor.deep(data) });
          // espelha no stdout (docker logs) só o que ajuda: ignora debug e chamadas HTTP bem-sucedidas
          if (level === 'error') log.error(msg);
          else if (level === 'warn') log.warn(msg);
          else if (kind !== 'http' && level !== 'debug') log.info(msg);
        } catch (e) {
          log.error('Falha ao gravar evento da execução', { erro: errMsg(e) });
        }
      },
      item: (key: string, status: ItemStatus, info: { label?: string; detail?: string; error?: string } | undefined) => {
        if (closed) return;
        try {
          this.d.runs.addItem({ runId, key: redactor.text(key), status, label: info?.label && redactor.text(info.label), detail: info?.detail && redactor.text(info.detail), error: info?.error && redactor.text(info.error) });
        } catch (e) {
          log.error('Falha ao gravar item da execução', { erro: errMsg(e) });
        }
      },
    };
  }

  private buildContext(p: {
    id: string;
    def: AutomationDef;
    instance?: Instance;
    input: unknown;
    config: unknown;
    scope?: string;
    trigger: TriggerType;
    redactor: Redactor;
    rt: Runtime;
    counters: { ok: number; failed: number; skipped: number };
    w: ReturnType<Engine['writer']>;
  }): RunContext {
    const { id, def, instance, redactor, w, counters } = p;
    const stateOwner = instance?.id ?? `adhoc:${def.id}:${p.scope ?? '-'}`;
    let lastProgress = 0;

    const makeHttp = (logSuccess: boolean): HttpClient =>
      this.d.makeHttp((a) => {
        if (a.ok && !logSuccess) return;
        let target = a.url;
        try {
          const u = new URL(a.url);
          target = u.host + u.pathname;
        } catch {
          /* mantém a url crua */
        }
        w.event(a.ok ? 'info' : a.willRetry ? 'warn' : 'error', 'http', `${a.method} ${target} → ${a.status ?? 'erro de rede'} (${a.ms}ms${a.attempt > 1 ? `, tentativa ${a.attempt}` : ''})`, {
          method: a.method,
          url: redactor.url(a.url),
          status: a.status,
          ms: a.ms,
          attempt: a.attempt,
          bytes: a.bytes,
          willRetry: a.willRetry,
          error: a.error,
          response: a.bodySnippet,
          request: a.body,
        });
      });

    const resolveConnection = (role: string, required: boolean): ConnectionFull | undefined => {
      const req = def.connections?.[role];
      if (!req) throw new Error(`A automação "${def.id}" não declara o papel de conexão "${role}"`);
      const connId = instance?.connections[role];
      if (!connId) {
        if (required && !req.optional) throw new Error(instance ? `A instância "${instance.id}" não tem a conexão "${role}" configurada` : `Execução avulsa sem instância: informe as credenciais na entrada (papel "${role}")`);
        return undefined;
      }
      const c = this.d.connections.get(connId);
      if (!c) throw new Error(`Conexão "${connId}" (papel "${role}") não existe`);
      if (!req.systems.includes(c.system)) throw new Error(`Conexão "${connId}" é do sistema "${c.system}", mas o papel "${role}" aceita: ${req.systems.join(', ')}`);
      for (const s of Object.values(c.secrets)) redactor.add(s);
      return c;
    };

    const effects = this.d.effects;
    const fingerprints = this.d.fingerprints;
    const level = (l: Level) => (message: string, data?: unknown) => w.event(l, 'log', message, data);
    return {
      runId: id,
      automationId: def.id,
      instanceId: instance?.id,
      scope: p.scope,
      trigger: p.trigger,
      input: p.input,
      config: p.config,
      signal: p.rt.ac.signal,
      log: { debug: level('debug'), info: level('info'), warn: level('warn'), error: level('error') },
      async step(name, fn) {
        const t0 = Date.now();
        w.event('info', 'step', `▶ ${name}`);
        w.steps.push(name);
        try {
          const out = await fn();
          w.steps.pop();
          w.event('info', 'step', `✔ ${name} (${Date.now() - t0}ms)`);
          return out;
        } catch (e) {
          w.steps.pop();
          w.event('error', 'step', `✖ ${name}: ${errMsg(e)} (${Date.now() - t0}ms)`);
          throw e;
        }
      },
      http: makeHttp(true),
      newHttp: (o) => makeHttp(o?.logSuccess ?? true),
      item: (key, status, info) => {
        counters[status === 'ok' ? 'ok' : status === 'failed' ? 'failed' : 'skipped']++;
        w.item(key, status, info);
      },
      progress: (done, total, note) => {
        const now = Date.now();
        if (now - lastProgress < 1000 && done !== total) return; // no máximo 1 gravação por segundo
        lastProgress = now;
        try {
          this.d.runs.setProgress(id, { done, total, note });
        } catch {
          /* progresso é informativo */
        }
      },
      state: {
        get: (k) => this.d.state.get(stateOwner, k),
        set: (k, v) => this.d.state.set(stateOwner, k, v),
        delete: (k) => this.d.state.delete(stateOwner, k),
        keys: (prefix) => this.d.state.keys(stateOwner, prefix),
      },
      connection: (role) => resolveConnection(role, true)!,
      tryConnection: (role) => resolveConnection(role, false),
      sleep: (ms) =>
        new Promise<void>((resolve, reject) => {
          const signal = p.rt.ac.signal;
          if (signal.aborted) return reject(new AbortedError(p.rt.reason ?? 'cancel'));
          const onAbort = () => (clearTimeout(t), reject(new AbortedError(p.rt.reason ?? 'cancel')));
          // remove o ouvinte ao terminar normalmente (antes acumulava um por chamada em laços longos)
          const t = setTimeout(() => (signal.removeEventListener('abort', onAbort), resolve()), ms);
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      redact: (s) => redactor.add(s),
      async once(key, fn, opts) {
        if (!effects) throw new Error('ctx.once indisponível: plataforma sem armazenamento de efeitos');
        const existing = effects.get(stateOwner, key);
        if (existing?.status === 'done') {
          w.event('info', 'system', `Efeito "${key}" já executado antes: pulando`);
          return { ran: false, result: existing.result as never };
        }
        if (existing?.status === 'pending') {
          if ((opts?.onUncertain ?? 'skip') === 'skip') {
            w.event('warn', 'system', `Efeito "${key}" foi iniciado por outra execução (${existing.runId ?? '?'}) que parou no meio: pulando para não repetir`);
            return { ran: false, uncertain: true };
          }
          effects.release(stateOwner, key);
        }
        if (!effects.begin(stateOwner, key, id)) {
          w.event('info', 'system', `Efeito "${key}" já está sendo executado por outra execução: pulando`);
          return { ran: false };
        }
        try {
          const result = await fn();
          effects.done(stateOwner, key, result);
          return { ran: true, result };
        } catch (e) {
          effects.release(stateOwner, key); // falhou de forma conhecida: pode tentar de novo depois
          throw e;
        }
      },
      fingerprints(namespace) {
        if (!fingerprints) throw new Error('ctx.fingerprints indisponível: plataforma sem armazenamento');
        const owner = `${def.id}:${namespace}`;
        return { load: () => fingerprints.load(owner), set: (k, h) => fingerprints.set(owner, k, h), clear: () => fingerprints.clear(owner) };
      },
    };
  }
}

/** Promessa que rejeita quando o sinal de abortar dispara (para vencer a corrida contra a automação). */
function aborted(signal: AbortSignal, rt: Runtime): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(new AbortedError(rt.reason ?? 'cancel'));
    signal.addEventListener('abort', () => reject(new AbortedError(rt.reason ?? 'cancel')), { once: true });
  });
}
