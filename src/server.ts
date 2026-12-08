import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { ConflictError, ValidationError } from './platform/engine.js';
import type { Platform } from './platform/platform.js';
import type { RunRow } from './platform/stores.js';

const MAX_BODY_BYTES = 2_000_000;

export interface AppOptions {
  platform: Platform;
  /** Protege /webhook/*, /sync e /jobs/*. Se vazio, essas rotas ficam abertas (não recomendado fora de rede privada). */
  webhookSecret: string;
}

/**
 * Rotas:
 *  GET  /health
 *  POST /webhook/<caminho> e POST /sync   -> gatilhos "avulsos" declarados pelas automações (ex.: o Painel). Header x-webhook-secret.
 *  GET  /jobs/<id>                        -> status/resultado de uma execução (formato compatível com o Painel). Header x-webhook-secret.
 *  POST /hooks/<instância>/<token>        -> webhooks de entrada de sistemas externos (ex.: CRM). O token da instância é a autenticação.
 */
export function createApp(opts: AppOptions): Server {
  return createServer(async (req, res) => {
    try {
      await handle(req, res, opts);
    } catch (e) {
      if (e instanceof HttpFail) return send(res, e.status, { error: e.message });
      console.error(JSON.stringify({ level: 'error', msg: 'erro não tratado no servidor', erro: e instanceof Error ? e.message : String(e) }));
      send(res, 500, { error: 'Erro interno' });
    }
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, { platform, webhookSecret }: AppOptions) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, automacoes: platform.registry.list().length });

  // ── webhooks de entrada: autenticados pelo token da própria instância ──
  const hook = /^\/hooks\/([^/]+)\/([^/]+)$/.exec(path);
  if (hook && req.method === 'POST') return inbound(req, res, platform, decodeURIComponent(hook[1]!), decodeURIComponent(hook[2]!));

  // ── demais rotas: segredo global ──
  if (webhookSecret && !safeEqual(String(req.headers['x-webhook-secret'] ?? ''), webhookSecret)) throw new HttpFail(401, 'Não autorizado');

  if (req.method === 'GET' && path.startsWith('/jobs/')) {
    const run = platform.runs.get(path.slice('/jobs/'.length));
    return run ? send(res, 200, legacyJob(run)) : send(res, 404, { error: 'Job não encontrado' });
  }

  if (req.method === 'POST' && (path === '/sync' || path.startsWith('/webhook/'))) {
    const routePath = path === '/sync' ? 'sync' : path.slice('/webhook/'.length);
    const found = platform.registry.webhookRoute(routePath);
    if (!found) throw new HttpFail(404, 'Webhook desconhecido');
    const body = await readJson(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpFail(400, 'Corpo precisa ser um JSON objeto');
    try {
      const input = found.route.map ? found.route.map(body as Record<string, unknown>) : body;
      const { run } = platform.engine.start({ automationId: found.def.id, trigger: 'webhook', input });
      const prontuario = (run.input as { prontuario?: string } | null)?.prontuario;
      return send(res, 202, { jobId: run.id, runId: run.id, status: 'running', automation: found.def.id, ...(prontuario ? { prontuario } : {}) });
    } catch (e) {
      if (e instanceof ConflictError) return send(res, 409, { error: e.message, jobId: e.runId });
      if (e instanceof ValidationError) throw new HttpFail(400, e.message);
      throw e;
    }
  }

  throw new HttpFail(404, 'Rota não encontrada');
}

async function inbound(req: IncomingMessage, res: ServerResponse, platform: Platform, instanceId: string, token: string) {
  const inst = platform.instances.get(instanceId);
  // compara sempre (mesmo sem instância) e responde 404 igual: não revela quais instâncias existem
  const tokenOk = safeEqual(token, inst?.webhookToken ?? 'x'.repeat(48));
  const def = inst && platform.registry.get(inst.automationId);
  if (!inst || !tokenOk || !def?.triggers?.inbound) throw new HttpFail(404, 'Webhook desconhecido');

  const body = await readJson(req);
  if (body === null || typeof body !== 'object') throw new HttpFail(400, 'Corpo precisa ser JSON (objeto ou lista)');

  // Instância desligada: guarda para você ver que chegou, e responde 200 para o remetente não ficar reenviando.
  if (!inst.enabled) {
    const r = platform.inbox.enqueue({ instanceId, payload: body, status: 'ignored', reason: 'Instância desligada' });
    return send(res, 200, { status: 'ignored', reason: 'instance_disabled', inboxId: r.id });
  }

  let key: string | undefined;
  try {
    key = def.triggers.inbound.idempotencyKey?.(body);
  } catch {
    key = undefined; // payload fora do formato esperado: a validação da automação vai registrar o erro
  }
  const r = platform.inbox.enqueue({ instanceId, idempotencyKey: key, payload: body }); // gravado ANTES de responder
  if (r.duplicate) return send(res, 200, { status: 'duplicate', inboxId: r.id });
  platform.inboxWorker.kick();
  return send(res, 202, { status: 'accepted', inboxId: r.id });
}

/** Formato do /jobs/<id> que o Painel já conhece (status: running | ok | partial | aborted | failed). */
function legacyJob(run: RunRow) {
  const i = (run.input ?? {}) as Record<string, unknown>;
  const status = run.status === 'queued' ? 'running' : run.status === 'cancelled' || run.status === 'interrupted' ? 'aborted' : run.status;
  return {
    id: run.id,
    automation: run.automationId,
    prontuario: i.prontuario,
    contaId: run.scope ?? undefined,
    automationId: i.automation_id,
    sample: i.sample,
    dryRun: i.dry_run,
    status,
    startedAt: new Date(run.startedAt ?? run.createdAt).toISOString(),
    finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : undefined,
    report: run.summary ?? undefined,
    error: run.error ?? undefined,
    progress: run.progress ?? undefined,
  };
}

class HttpFail extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

const safeEqual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpFail(413, 'Corpo grande demais');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpFail(400, 'Corpo precisa ser um JSON válido');
  }
}
