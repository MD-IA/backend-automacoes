import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/** Faixas que um servidor NUNCA deve acessar a pedido de um usuário (SSRF): loopback, redes privadas, link-local, metadados de nuvem… */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(net, prefix, 'ipv6');

export function isPrivateAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip); // IPv4 dentro de IPv6
  if (mapped) return blocked.check(mapped[1]!, 'ipv4');
  const v = isIP(ip);
  return v === 4 ? blocked.check(ip, 'ipv4') : v === 6 ? blocked.check(ip, 'ipv6') : true;
}

/**
 * Garante que a URL é http(s) e que o host resolve SÓ para endereços públicos.
 * Limitação conhecida: entre esta checagem e a conexão o DNS pode mudar (DNS rebinding); a janela é de milissegundos.
 */
export async function assertPublicHttpUrl(url: string, resolve: (host: string) => Promise<string[]> = defaultResolve): Promise<void> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('URL inválida');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Só URLs http(s) são permitidas');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : await resolve(host).catch(() => {
    throw new Error(`Não foi possível resolver o endereço ${host}`);
  });
  if (!addrs.length || addrs.some(isPrivateAddress)) throw new Error(`Endereço bloqueado: ${host} aponta para uma rede interna/privada`);
}

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
