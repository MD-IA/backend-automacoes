import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from './api.js';
import { LoginLimiter } from './platform/auth.js';
import { ConflictError, ShuttingDownError, ValidationError } from './platform/engine.js';
import type { Platform } from './platform/platform.js';
import type { RunRow } from './platform/stores.js';
import { HttpFail, readJson, safeEqual, send } from './server-util.js';

export interface AppOptions {
  platform: Platform;
  /** Protege /webhook/*, /sync e /jobs/*. Se vazio, essas rotas ficam abertas (não recomendado fora de rede privada). */
  webhookSecret: string;
  /** Pasta da interface compilada (padrão: dist/web ao lado do servidor). */
  webDir?: string;
  limiter?: LoginLimiter;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function defaultWebDir(): string | undefined {
  const candidates = [fileURLToPath(new URL('./web', import.meta.url)), resolve('dist/web')];
  return candidates.find((d) => existsSync(join(d, 'index.html')));
}

/**
 * Rotas:
 *  GET  /health                          -> processo vivo (liveness)
 *  GET  /health/ready                    -> pronto: banco aceita escrita e agendador girando (readiness; usado pelo Docker)
 *  /api/*                                 -> API da interface (login por cookie de sessão + CSRF)
 *  POST /webhook/<caminho> e POST /sync   -> gatilhos "avulsos" declarados pelas automações (ex.: o Painel). Header x-webhook-secret.
 *  GET  /jobs/<id>                        -> status/resultado de uma execução (formato compatível com o Painel). Header x-webhook-secret.
 *  POST /hooks/<instância>                -> webhooks de entrada de sistemas externos (ex.: CRM). Token da instância no header x-webhook-token.
 *  POST /hooks/<instância>/<token>        -> o mesmo, com o token na URL (compatibilidade; a URL acaba em logs de proxy)
 *  GET  /*                                -> interface web (arquivos estáticos, com fallback para index.html)
 */
export function createApp(opts: AppOptions): Server {
  const webDir = opts.webDir ?? defaultWebDir();
  const limiter = opts.limiter ?? new LoginLimiter();
  const server = createServer(async (req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try {
      await handle(req, res, { ...opts, webDir, limiter });
    } catch (e) {
      if (e instanceof HttpFail) return send(res, e.status, { error: e.message, ...(e.extra ?? {}) });
      // Deploy em andamento: o remetente deve tentar de novo em instantes (não é erro dele nem nosso)
      if (e instanceof ShuttingDownError) return send(res, 503, { error: e.message }, { 'retry-after': '10' });
      console.error(JSON.stringify({ level: 'error', msg: 'erro não tratado no servidor', erro: e instanceof Error ? e.message : String(e) }));
      if (!res.headersSent) send(res, 500, { error: 'Erro interno' });
    }
  });
  // Cliente lento não segura conexão para sempre (slowloris)
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  return server;
}

async function handle(req: IncomingMessage, res: ServerResponse, o: AppOptions & { limiter: LoginLimiter }) {
  const { platform, webhookSecret } = o;
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, automacoes: platform.registry.list().length });
  if (req.method === 'GET' && path === '/health/ready') {
    const r = platform.readiness();
    return send(res, r.ok ? 200 : 503, r);
  }

  if (path === '/api' || path.startsWith('/api/')) return handleApi(req, res, url, { platform, limiter: o.limiter });

  // ── webhooks de entrada: autenticados pelo token da própria instância ──
  const hook = /^\/hooks\/([^/]+)(?:\/([^/]+))?$/.exec(path);
  if (hook && req.method === 'POST') {
    const token = hook[2] !== undefined ? decodeURIComponent(hook[2]) : String(req.headers['x-webhook-token'] ?? '');
    return inbound(req, res, platform, decodeURIComponent(hook[1]!), token);
  }

  // ── gatilhos avulsos e /jobs: segredo global ──
  const isLegacy = path === '/sync' || path.startsWith('/webhook/') || path.startsWith('/jobs/');
  if (isLegacy) {
    if (webhookSecret && !safeEqual(String(req.headers['x-webhook-secret'] ?? ''), webhookSecret)) throw new HttpFail(401, 'Não autorizado');

    if (req.method === 'GET' && path.startsWith('/jobs/')) {
      const run = platform.runs.get(path.slice('/jobs/'.length));
      return run ? send(res, 200, legacyJob(run)) : send(res, 404, { error: 'Job não encontrado' });
    }

    if (req.method === 'POST') {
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
        if (e instanceof ShuttingDownError) return send(res, 503, { error: e.message }, { 'retry-after': '10' });
        if (e instanceof ValidationError) throw new HttpFail(400, e.message);
        throw e;
      }
    }
    throw new HttpFail(404, 'Rota não encontrada');
  }

  // ── interface web ──
  if ((req.method === 'GET' || req.method === 'HEAD') && o.webDir) return serveStatic(o.webDir, path, req, res);

  throw new HttpFail(404, 'Rota não encontrada');
}

function serveStatic(webDir: string, urlPath: string, req: IncomingMessage, res: ServerResponse) {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath);
  } catch {
    throw new HttpFail(400, 'Caminho inválido');
  }
  if (rel.includes('\0')) throw new HttpFail(400, 'Caminho inválido');
  const root = resolve(webDir);
  let file = resolve(join(root, normalize(rel)));
  if (file !== root && !file.startsWith(root + sep)) throw new HttpFail(403, 'Acesso negado'); // bloqueia ../
  const isAsset = existsSync(file) && statSync(file).isFile();
  if (!isAsset) {
    if (extname(rel)) throw new HttpFail(404, 'Arquivo não encontrado'); // /assets/x.js inexistente: 404, não index.html
    file = join(root, 'index.html'); // rotas da SPA (/execucoes/123)
  }
  const hashed = file.includes(`${sep}assets${sep}`);
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  if (req.method === 'HEAD') return void res.end();
  createReadStream(file).pipe(res);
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
