import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from './api.js';
import { ConflictError, ValidationError } from './platform/engine.js';
import type { Platform } from './platform/platform.js';
import type { RunRow, TriggerType } from './platform/stores.js';
import { HttpFail, readJson, safeEqual, send } from './server-util.js';

export interface AppOptions {
  platform: Platform;
  /** Protege /webhook/* e /jobs/* (header x-webhook-secret). Se vazio, essas rotas ficam abertas (não recomendado). */
  webhookSecret: string;
  /** Pasta do painel compilado (padrão: dist/painel ao lado do servidor). */
  webDir?: string;
  /** Supabase do painel: liberado no CSP para o navegador fazer login e ler as tabelas. */
  painelSupabaseUrl?: string;
  /** Origens extras (painel hospedado em outro domínio) que podem chamar /api. */
  allowedOrigins?: string[];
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

function securityHeaders(supabaseUrl?: string): Record<string, string> {
  let supa = '';
  try {
    if (supabaseUrl) {
      const u = new URL(supabaseUrl);
      supa = ` ${u.origin} wss://${u.host}`;
    }
  } catch {
    /* URL inválida: o painel não vai conseguir falar com o Supabase, mas o hub segue no ar */
  }
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'cross-origin-opener-policy': 'same-origin',
    'content-security-policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data:; font-src 'self' https://fonts.gstatic.com; connect-src 'self'${supa}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  };
}

function defaultWebDir(): string | undefined {
  const candidates = [fileURLToPath(new URL('./painel', import.meta.url)), resolve('dist/painel')];
  return candidates.find((d) => existsSync(join(d, 'index.html')));
}

/** De onde veio o disparo: o painel manda `origem` ("manual" no botão Executar, "agendamento" no cron). */
function triggerOf(body: Record<string, unknown>): TriggerType {
  const o = String(body.origem ?? body.trigger ?? '').toLowerCase();
  if (o === 'manual') return 'manual';
  if (['agendamento', 'agendado', 'schedule', 'cron'].includes(o)) return 'schedule';
  return 'webhook';
}

/**
 * Rotas:
 *  GET  /health
 *  POST /webhook/<caminho>  -> o painel (Supabase) manda executar uma automação para uma conta. Header x-webhook-secret.
 *  GET  /jobs/<id>          -> status/resultado de uma execução. Header x-webhook-secret.
 *  /api/*                   -> API do painel (logs das execuções), autenticada pelo login do Supabase do painel.
 *  GET  /*                  -> o painel (arquivos estáticos, com fallback para index.html)
 */
export function createApp(opts: AppOptions): Server {
  const webDir = opts.webDir ?? defaultWebDir();
  const headers = securityHeaders(opts.painelSupabaseUrl);
  return createServer(async (req, res) => {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    try {
      await handle(req, res, { ...opts, webDir });
    } catch (e) {
      if (e instanceof HttpFail) return send(res, e.status, { error: e.message, ...(e.extra ?? {}) });
      console.error(JSON.stringify({ level: 'error', msg: 'erro não tratado no servidor', erro: e instanceof Error ? e.message : String(e) }));
      if (!res.headersSent) send(res, 500, { error: 'Erro interno' });
    }
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, o: AppOptions) {
  const { platform, webhookSecret } = o;
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, automacoes: platform.registry.list().length, painel: !!platform.painel });

  if (path === '/api' || path.startsWith('/api/')) {
    const origin = String(req.headers.origin ?? '');
    if (origin && o.allowedOrigins?.includes(origin.replace(/\/+$/, ''))) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('access-control-max-age', '600');
    }
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();
    return handleApi(req, res, url, { platform });
  }

  // ── chamadas do painel (Supabase): segredo compartilhado ──
  if (path.startsWith('/webhook/') || path === '/sync' || path.startsWith('/jobs/')) {
    if (webhookSecret && !safeEqual(String(req.headers['x-webhook-secret'] ?? ''), webhookSecret)) throw new HttpFail(401, 'Não autorizado');

    if (req.method === 'GET' && path.startsWith('/jobs/')) {
      const run = platform.runs.get(path.slice('/jobs/'.length));
      return run ? send(res, 200, jobView(run)) : send(res, 404, { error: 'Job não encontrado' });
    }

    if (req.method === 'POST' && !path.startsWith('/jobs/')) {
      const routePath = path === '/sync' ? 'sync' : path.slice('/webhook/'.length);
      const found = platform.registry.webhookRoute(routePath);
      if (!found) throw new HttpFail(404, 'Webhook desconhecido');
      const body = await readJson(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpFail(400, 'Corpo precisa ser um JSON objeto');
      const b = body as Record<string, unknown>;
      try {
        const input = found.route.map ? found.route.map(b) : b;
        const { run } = platform.engine.start({ automationId: found.def.id, trigger: triggerOf(b), input });
        return send(res, 202, { jobId: run.id, runId: run.id, status: 'running', automation: found.def.id, contaId: run.scope ?? undefined });
      } catch (e) {
        if (e instanceof ConflictError) return send(res, 409, { error: 'Já existe uma execução desta automação em andamento para esta conta', jobId: e.runId });
        if (e instanceof ValidationError) throw new HttpFail(400, e.message);
        throw e;
      }
    }
    throw new HttpFail(404, 'Rota não encontrada');
  }

  // ── painel ──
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

/** Status de uma execução para quem chamou o webhook (status: running | ok | partial | ignored | aborted | failed). */
function jobView(run: RunRow) {
  const i = (run.input ?? {}) as Record<string, unknown>;
  const status = run.status === 'queued' ? 'running' : run.status === 'cancelled' || run.status === 'interrupted' ? 'aborted' : run.status;
  return {
    id: run.id,
    automation: run.automationId,
    contaId: run.scope ?? undefined,
    automationId: i.automation_id,
    trigger: run.trigger,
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
