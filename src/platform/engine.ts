import { randomUUID } from 'node:crypto';
import type { AttemptInfo } from '../http.js';
import type { HttpClient, Logger } from '../types.js';
import { ValidationError, type AutomationDef, type Level, type RunContext, type RunResult } from './automation.js';
import { Redactor } from './redact.js';
import type { Registry } from './registry.js';
import type { ConnectionFull, ConnectionsStore, EventKind, Instance, InstancesStore, ItemStatus, RunRow, RunsStore, RunStatus, StateStore, TriggerType } from './stores.js';

export { ValidationError };

export class ConflictError extends Error {
  constructor(public readonly runId: string) {
    super('Já existe uma execução em andamento para esta chave de concorrência');
    this.name = 'ConflictError';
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
  /** Resolve com a execução já finalizada (nunca rejeita). */
  done: Promise<RunRow>;
}

export interface EngineDeps {
  runs: RunsStore;
  instances: InstancesStore;
  connections: ConnectionsStore;
  state: StateStore;
  registry: Registry;
  log: Logger;
  /** Cria o cliente HTTP; `onAttempt` recebe cada tentativa para entrar no log da execução. */
  makeHttp: (onAttempt: (a: AttemptInfo) => void) => HttpClient;
  /** Máximo de execuções ao mesmo tempo (o resto espera na fila). */
  maxConcurrent: number;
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

/**
 * Motor de execução: valida a entrada, impõe concorrência por chave, limita execuções simultâneas,
 * aplica timeout/cancelamento e grava TUDO (eventos, itens, status) para consulta posterior.
 */
export class Engine {
  private readonly locks = new Map<string, Lock>();
  private readonly runtimes = new Map<string, Runtime>();
  private readonly slotWaiters: Array<() => void> = [];
  private readonly pending = new Set<Promise<RunRow>>();
  private activeSlots = 0;
  private closing = false;

  constructor(private readonly d: EngineDeps) {}

  /** Inicia uma execução. Lança ValidationError (entrada/config inválida) ou ConflictError (já em andamento). */
  start(req: StartRequest): StartResult {
    if (this.closing) throw new Error('Servidor encerrando: não aceita novas execuções');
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
    this.d.runs.create({ id, automationId: def.id, automationVersion: def.version, instanceId: instance?.id, scope, trigger: req.trigger, input: redactor.deep(input), parentRunId: req.parentRunId });

    let release!: () => void;
    const myTurn = new Promise<void>((r) => (release = r));
    if (lockKey) this.locks.set(lockKey, { promise: myTurn, runId: id });

    const done = this.execute({ id, def, instance, input, config, scope, trigger: req.trigger, redactor, prev, release, lockKey });
    this.pending.add(done);
    void done.finally(() => this.pending.delete(done));
    return { run: this.d.runs.get(id)!, done };
  }

  /** Registra uma execução que NÃO chegou a rodar (ex.: agendamento pulado porque a anterior ainda roda). */
  record(req: StartRequest, status: Extract<RunStatus, 'ignored' | 'failed'>, message: string): RunRow {
    const def = this.d.registry.get(req.automationId);
    const id = randomUUID();
    const scope = req.scope ?? (req.instanceId ? this.d.instances.get(req.instanceId)?.scope ?? undefined : undefined);
    this.d.runs.create({ id, automationId: req.automationId, automationVersion: def?.version, instanceId: req.instanceId, scope, trigger: req.trigger, status });
    this.d.runs.addEvent({ runId: id, level: status === 'failed' ? 'error' : 'warn', kind: 'system', message });
    this.d.runs.finish(id, { status, error: status === 'failed' ? message : undefined, summary: { motivo: message }, itemsOk: 0, itemsFailed: 0, itemsSkipped: 0 });
    return this.d.runs.get(id)!;
  }

  cancel(runId: string): boolean {
    const rt = this.runtimes.get(runId);
    if (!rt || rt.ac.signal.aborted) return false;
    rt.reason = 'cancel';
    rt.ac.abort();
    return true;
  }

  isRunning(runId: string): boolean {
    return this.runtimes.has(runId);
  }

  activeRuns(): number {
    return this.runtimes.size;
  }

  /** Desligamento gracioso: pede para parar e espera até `timeoutMs`. O que não terminar vira "interrompido" no próximo boot. */
  async shutdown(timeoutMs = 25_000): Promise<void> {
    this.closing = true;
    for (const rt of this.runtimes.values()) {
      rt.reason ??= 'shutdown';
      rt.ac.abort();
    }
    await Promise.race([Promise.allSettled([...this.pending]), new Promise((r) => setTimeout(r, timeoutMs).unref())]);
  }

  // ───────────────────────────── execução ─────────────────────────────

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
    const rt: Runtime = { ac: new AbortController() };
    this.runtimes.set(id, rt);
    const counters = { ok: 0, failed: 0, skipped: 0 };
    const log = this.d.log.child({ run: id, automation: def.id, scope: p.scope });
    const w = this.writer(id, redactor, log);
    let slot = false;
    let timer: NodeJS.Timeout | undefined;
    let status: RunStatus = 'ok';
    let error: string | undefined;
    let summary: unknown;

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
      const work = Promise.resolve().then(() => def.run(ctx));
      work.catch(() => undefined); // se o timeout vencer a corrida, não deixa rejeição solta
      const result = (await Promise.race([work, aborted(rt.ac.signal, rt)])) as RunResult | void;
      status = result?.status ?? 'ok';
      summary = result?.summary;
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
      this.d.runs.finish(id, { status, error, summary: summary === undefined ? undefined : redactor.deep(summary), itemsOk: counters.ok, itemsFailed: counters.failed, itemsSkipped: counters.skipped });
      log.info(`Execução finalizada: ${status}`, { status, erro: error });
      if (slot) this.releaseSlot();
      this.runtimes.delete(id);
      if (p.lockKey && this.locks.get(p.lockKey)?.runId === id) this.locks.delete(p.lockKey);
      p.release();
    }
    return this.d.runs.get(id)!;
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
          const t = setTimeout(resolve, ms);
          p.rt.ac.signal.addEventListener('abort', () => (clearTimeout(t), reject(new AbortedError(p.rt.reason ?? 'cancel'))), { once: true });
        }),
      redact: (s) => redactor.add(s),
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
