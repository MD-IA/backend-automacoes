import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BlockList, isIP } from 'node:net';

export class HttpFail extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string | string[]> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};

export const safeEqual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export async function readJson(req: IncomingMessage, maxBytes = 2_000_000): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new HttpFail(413, 'Corpo grande demais');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpFail(400, 'Corpo precisa ser um JSON válido');
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/**
 * Proxies confiáveis: só deles aceitamos X-Forwarded-For / X-Forwarded-Proto.
 * Sem isso, qualquer cliente que fale direto com a porta do Node inventa o próprio IP
 * (e escapa do limite de tentativas de login) ou finge estar em HTTPS.
 */
export class TrustedProxies {
  private readonly list = new BlockList();
  private readonly any: boolean;

  constructor(entries: string[]) {
    this.any = entries.includes('*');
    for (const raw of entries) {
      const e = raw.trim();
      if (!e || e === '*') continue;
      if (e === 'loopback') {
        this.list.addSubnet('127.0.0.0', 8, 'ipv4');
        this.list.addAddress('::1', 'ipv6');
      } else if (e === 'private') {
        this.list.addSubnet('10.0.0.0', 8, 'ipv4');
        this.list.addSubnet('172.16.0.0', 12, 'ipv4');
        this.list.addSubnet('192.168.0.0', 16, 'ipv4');
        this.list.addSubnet('fc00::', 7, 'ipv6');
      } else {
        const [addr, bits] = e.split('/');
        const type = isIP(addr ?? '') === 6 ? 'ipv6' : 'ipv4';
        if (!isIP(addr ?? '')) throw new Error(`TRUSTED_PROXIES: entrada inválida "${e}"`);
        if (bits !== undefined) this.list.addSubnet(addr!, Number(bits), type);
        else this.list.addAddress(addr!, type);
      }
    }
  }

  has(ip: string | undefined): boolean {
    if (!ip) return false;
    if (this.any) return true;
    const addr = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
    const type = isIP(addr);
    return type !== 0 && this.list.check(addr, type === 6 ? 'ipv6' : 'ipv4');
  }
}

let defaultTrusted = new TrustedProxies(['loopback', 'private']);
export const setTrustedProxies = (t: TrustedProxies) => (defaultTrusted = t);

const strip = (ip: string) => (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip);

/**
 * IP real do cliente. Percorre a cadeia da DIREITA para a esquerda (a parte da direita foi escrita
 * pelos nossos proxies; a da esquerda, o cliente pode ter inventado) e para no primeiro IP não confiável.
 */
export function clientIp(req: IncomingMessage, trusted = defaultTrusted): string {
  const remote = strip(req.socket.remoteAddress ?? '');
  if (!trusted.has(remote)) return remote || 'desconhecido';
  const chain = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .map((x) => strip(x.trim()))
    .filter(Boolean);
  for (let i = chain.length - 1; i >= 0; i--) {
    const ip = chain[i]!;
    if (!trusted.has(ip) || i === 0) return isIP(ip) ? ip : remote;
  }
  return remote || 'desconhecido';
}

/** HTTPS? Só acredita no X-Forwarded-Proto quando quem o mandou é um proxy confiável. */
export const isHttps = (req: IncomingMessage, trusted = defaultTrusted) =>
  (req.socket as { encrypted?: boolean }).encrypted === true || (trusted.has(strip(req.socket.remoteAddress ?? '')) && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim() === 'https');
