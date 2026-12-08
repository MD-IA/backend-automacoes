import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isProntuarioId, LEGACY_WEBHOOK_PATHS } from './integrations/prontuarios/index.js';
import { JobConflictError, type JobRunner } from './jobs.js';
import type { ProntuarioId } from './types.js';

const MAX_BODY_BYTES = 1_000_000;
const MAX_SAMPLE = 100;

export interface AppOptions {
  runner: JobRunner;
  /** Se vazio, o servidor aceita chamadas sem autenticação (não recomendado fora de rede privada). */
  webhookSecret: string;
}

/**
 * Rotas:
 *  GET  /health
 *  POST /sync                          -> usa body.prontuario_type
 *  POST /webhook/importacao-fgw        -> aliases dos webhooks antigos do n8n
 *  POST /webhook/importacao-amplimed
 *  POST /webhook/importacao-all4clinic
 *  GET  /jobs/:id                      -> status e relatório do job
 * O corpo é o mesmo que o Painel já envia ao n8n: { conta_id, automation_id, api_token, crm_api_token, prontuario_type }.
 */
export function createApp({ runner, webhookSecret }: AppOptions): Server {
  return createServer(async (req, res) => {
    try {
      await handle(req, res, runner, webhookSecret);
    } catch (e) {
      if (e instanceof HttpFail) return send(res, e.status, { error: e.message });
      console.error(JSON.stringify({ level: 'error', msg: 'erro não tratado no servidor', erro: e instanceof Error ? e.message : String(e) }));
      send(res, 500, { error: 'Erro interno' });
    }
  });
}

async function handle(req: IncomingMessage, res: ServerResponse, runner: JobRunner, secret: string) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true });

  if (secret && !safeEqual(String(req.headers['x-webhook-secret'] ?? ''), secret)) throw new HttpFail(401, 'Não autorizado');

  if (req.method === 'GET' && path.startsWith('/jobs/')) {
    const job = runner.get(path.slice('/jobs/'.length));
    return job ? send(res, 200, job) : send(res, 404, { error: 'Job não encontrado' });
  }

  if (req.method === 'POST' && (path === '/sync' || path.startsWith('/webhook/'))) {
    const body = await readJson(req);
    const fromPath = path === '/sync' ? undefined : LEGACY_WEBHOOK_PATHS[path.slice('/webhook/'.length)];
    if (path !== '/sync' && !fromPath) throw new HttpFail(404, 'Webhook desconhecido');

    const declared = body.prontuario_type;
    if (declared !== undefined && !isProntuarioId(declared)) throw new HttpFail(400, `prontuario_type inválido: use feegow, amplimed ou all4clinic`);
    const prontuario: ProntuarioId | undefined = fromPath ?? (declared as ProntuarioId | undefined);
    if (!prontuario) throw new HttpFail(400, 'prontuario_type é obrigatório');
    if (fromPath && declared && declared !== fromPath) throw new HttpFail(400, 'prontuario_type não corresponde ao webhook chamado');

    const apiToken = requireString(body, 'api_token');
    const dryRun = body.dry_run === true;
    // No dry_run nada vai ao CRM, então o token do CRM não é exigido
    const crmToken = dryRun ? (optionalString(body, 'crm_api_token') ?? '') : requireString(body, 'crm_api_token');
    const contaId = optionalString(body, 'conta_id');
    const automationId = optionalString(body, 'automation_id');
    // Campos opcionais de teste (o Painel não manda): { "sample": 5, "dry_run": true }
    const sample = optionalSample(body);

    try {
      const job = runner.start({ prontuario, apiToken, crmToken, contaId, automationId, sample, dryRun });
      return send(res, 202, { jobId: job.id, status: job.status, prontuario });
    } catch (e) {
      if (e instanceof JobConflictError) return send(res, 409, { error: e.message, jobId: e.jobId });
      throw e;
    }
  }

  throw new HttpFail(404, 'Rota não encontrada');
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

/** Os tokens chegam com espaço/tab nas pontas (já aconteceu com o do Feegow): sempre trim. */
function requireString(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  if (typeof v !== 'string' || !v.trim()) throw new HttpFail(400, `${key} é obrigatório`);
  return v.trim();
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const v = body[key];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function optionalSample(body: Record<string, unknown>): number | undefined {
  const v = body.sample;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_SAMPLE) throw new HttpFail(400, `sample deve ser um inteiro entre 1 e ${MAX_SAMPLE}`);
  return v;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpFail(413, 'Corpo grande demais');
    chunks.push(chunk as Buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* cai no erro abaixo */
  }
  throw new HttpFail(400, 'Corpo precisa ser um JSON objeto');
}
