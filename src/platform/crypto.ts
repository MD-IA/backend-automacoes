import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';

/** Deriva a chave de 32 bytes (AES-256) a partir de APP_SECRET_KEY. */
export function deriveKey(secret: string): Buffer {
  if (secret.length < 24) throw new Error('APP_SECRET_KEY precisa ter pelo menos 24 caracteres (gere com: openssl rand -hex 32)');
  return scryptSync(secret, 'sync-contatos/connections/v1', 32);
}

/** Identificador curto e público de uma chave (não revela nada dela): fica gravado ao lado do dado cifrado. */
export const keyId = (key: Buffer): string => createHash('sha256').update('kid:').update(key).digest('hex').slice(0, 12);

/**
 * AES-256-GCM. Formato: iv(12) | tag(16) | texto cifrado. Adulteração é detectada na abertura.
 * `aad` (dado associado) amarra o texto cifrado ao seu dono (ex.: id da conexão): copiar o segredo
 * de uma linha para outra passa a ser detectado.
 */
export function seal(key: Buffer, plain: string, aad?: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

export function open(key: Buffer, blob: Uint8Array, aad?: string): string {
  const buf = Buffer.from(blob);
  if (buf.length < 29) throw new Error('Dado criptografado inválido');
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

/**
 * Chave atual + chaves anteriores (para ROTACIONAR a APP_SECRET_KEY sem perder nada):
 * grava sempre com a atual; lê com a que cifrou (pelo id) e, no formato antigo sem id, tenta todas.
 */
export class Keyring {
  readonly current: { id: string; key: Buffer };
  private readonly byId = new Map<string, Buffer>();

  constructor(current: Buffer, previous: Buffer[] = []) {
    this.current = { id: keyId(current), key: current };
    for (const k of [current, ...previous]) this.byId.set(keyId(k), k);
  }

  static fromSecrets(current: string, previous: string[] = []): Keyring {
    return new Keyring(deriveKey(current), previous.filter(Boolean).map(deriveKey));
  }

  get(id: string): Buffer | undefined {
    return this.byId.get(id);
  }

  all(): Buffer[] {
    return [...this.byId.values()];
  }
}
