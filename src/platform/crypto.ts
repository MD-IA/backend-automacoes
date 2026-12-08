import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/** Deriva a chave de 32 bytes (AES-256) a partir de APP_SECRET_KEY. */
export function deriveKey(secret: string): Buffer {
  if (secret.length < 24) throw new Error('APP_SECRET_KEY precisa ter pelo menos 24 caracteres (gere com: openssl rand -hex 32)');
  return scryptSync(secret, 'sync-contatos/connections/v1', 32);
}

/** AES-256-GCM. Formato: iv(12) | tag(16) | texto cifrado. Adulteração é detectada na abertura. */
export function seal(key: Buffer, plain: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

export function open(key: Buffer, blob: Uint8Array): string {
  const buf = Buffer.from(blob);
  if (buf.length < 29) throw new Error('Dado criptografado inválido');
  const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}
