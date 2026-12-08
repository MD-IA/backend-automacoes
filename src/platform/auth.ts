import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { open, seal, type Keyring } from './crypto.js';
import type { DB } from './db.js';

const scryptAsync = (pw: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scrypt(pw, salt, keylen, opts, (e, k) => (e ? reject(e) : resolve(k))));

// scrypt N=2^15 (≈ 32 MB por verificação): o dobro do custo antigo para quem tenta adivinhar senhas offline.
// Hashes antigos (N=2^14) continuam válidos e são refeitos com o custo novo no próximo login.
const N = 32768;
const R = 8;
const P = 1;
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;
export const MIN_PASSWORD = 10;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt:${N}:${R}:${P}:${salt.toString('base64')}:${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split(':');
  if (alg !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(password.normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: MAXMEM });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** O hash foi feito com custo menor que o atual? (então é refeito no login) */
export const needsRehash = (stored: string): boolean => {
  const [alg, n, r, p] = stored.split(':');
  return alg !== 'scrypt' || Number(n) < N || Number(r) < R || Number(p) < P;
};

// ───────────────────────────── TOTP (RFC 6238): código de 6 dígitos do app autenticador ─────────────────────────────

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

const TOTP_STEP = 30;
/** Código TOTP (SHA-1, 6 dígitos, passo de 30 s) do passo `step`. */
export function totpAt(secret: Buffer, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(msg).digest();
  const off = h[h.length - 1]! & 15;
  const bin = ((h[off]! & 0x7f) << 24) | (h[off + 1]! << 16) | (h[off + 2]! << 8) | h[off + 3]!;
  return String(bin % 1_000_000).padStart(6, '0');
}
export const totpStep = (now: number) => Math.floor(now / 1000 / TOTP_STEP);

/** Confere o código aceitando ±1 passo (relógio do celular adiantado/atrasado). Devolve o passo usado ou null. */
export function verifyTotp(secret: Buffer, code: string, now: number, lastStep: number | null): number | null {
  const c = code.replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const cur = totpStep(now);
  for (const step of [cur - 1, cur, cur + 1]) {
    if (lastStep !== null && step <= lastStep) continue; // o mesmo código não serve duas vezes (replay)
    const expected = Buffer.from(totpAt(secret, step));
    if (timingSafeEqual(expected, Buffer.from(c))) return step;
  }
  return null;
}

// ───────────────────────────── Usuários e perfis ─────────────────────────────

/**
 * admin: tudo (usuários via ctl, Conexões, instâncias, auditoria).
 * operator: dispara/cancela execuções e liga/desliga instâncias; não mexe em credenciais.
 * viewer: só leitura, com telefone/CPF mascarados.
 */
export type Role = 'admin' | 'operator' | 'viewer';
export const ROLES: Role[] = ['admin', 'operator', 'viewer'];
const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
export const atLeast = (role: Role, min: Role) => RANK[role] >= RANK[min];
export const isRole = (v: unknown): v is Role => typeof v === 'string' && (ROLES as string[]).includes(v);

export interface User {
  id: number;
  username: string;
  role: Role;
  mfa: boolean;
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}
interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  role: string;
  totp_secret: Uint8Array | null;
  totp_last_step: number | null;
  disabled: number;
  created_at: number;
  last_login_at: number | null;
}
const toUser = (r: UserRow): User => ({
  id: r.id,
  username: r.username,
  role: isRole(r.role) ? r.role : 'viewer',
  mfa: r.totp_secret !== null,
  disabled: r.disabled === 1,
  createdAt: r.created_at,
  lastLoginAt: r.last_login_at,
});

export type LoginResult = { ok: true; user: User } | { ok: false; mfaRequired?: boolean };

export interface Session {
  user: User;
  csrf: string;
  expiresAt: number;
}

const IDLE_MS = 12 * 3600_000; // sessão expira após 12h sem uso…
const ABSOLUTE_MS = 7 * 86_400_000; // …e no máximo 7 dias desde o login
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class AuthService {
  private dummyHash?: Promise<string>;

  /** `keyring` cifra o segredo do MFA (sem ele, o MFA não pode ser ligado). */
  constructor(
    private readonly db: DB,
    private readonly keyring: Keyring | null = null,
  ) {}

  hasUsers(): boolean {
    return (this.db.get<{ n: number }>('SELECT COUNT(*) n FROM users')?.n ?? 0) > 0;
  }

  async createUser(username: string, password: string, now = Date.now(), role: Role = 'admin'): Promise<User> {
    const name = username.trim();
    if (!/^[a-zA-Z0-9._@-]{3,64}$/.test(name)) throw new Error('Usuário inválido: 3 a 64 caracteres (letras, números, . _ @ -)');
    if (!isRole(role)) throw new Error(`Perfil inválido: use ${ROLES.join(', ')}`);
    this.assertPassword(password);
    const r = this.db.run('INSERT INTO users (username, password_hash, role, created_at) VALUES (?,?,?,?)', name, await hashPassword(password), role, now);
    return this.get(r.lastInsertRowid)!;
  }

  setRole(userId: number, role: Role): void {
    if (!isRole(role)) throw new Error(`Perfil inválido: use ${ROLES.join(', ')}`);
    this.db.run('UPDATE users SET role = ? WHERE id = ?', role, userId);
    this.db.run('DELETE FROM sessions WHERE user_id = ?', userId); // perfil novo vale já: obriga novo login
  }

  /** Liga o MFA: gera um segredo novo e devolve o que vai no app autenticador. */
  enableMfa(userId: number, issuer = 'Automacoes'): { secret: string; uri: string } {
    if (!this.keyring) throw new Error('MFA exige APP_SECRET_KEY configurada (o segredo do autenticador é guardado cifrado)');
    const u = this.get(userId);
    if (!u) throw new Error('Usuário não existe');
    const raw = randomBytes(20);
    const secret = base32Encode(raw);
    this.db.run('UPDATE users SET totp_secret = ?, totp_last_step = NULL WHERE id = ?', seal(this.keyring.current.key, secret, `totp:${userId}`), userId);
    this.db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    const label = encodeURIComponent(`${issuer}:${u.username}`);
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30` };
  }

  disableMfa(userId: number): void {
    this.db.run('UPDATE users SET totp_secret = NULL, totp_last_step = NULL WHERE id = ?', userId);
  }

  /** Re-cifra os segredos de MFA com a chave atual (rotação da APP_SECRET_KEY). */
  rotateMfa(): number {
    if (!this.keyring) return 0;
    let n = 0;
    for (const r of this.db.all<{ id: number; totp_secret: Uint8Array }>('SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL')) {
      const secret = this.openTotp(r.id, r.totp_secret);
      if (secret === null) continue;
      this.db.run('UPDATE users SET totp_secret = ? WHERE id = ?', seal(this.keyring.current.key, secret, `totp:${r.id}`), r.id);
      n++;
    }
    return n;
  }

  private openTotp(userId: number, blob: Uint8Array): string | null {
    for (const key of this.keyring?.all() ?? []) {
      try {
        return open(key, blob, `totp:${userId}`);
      } catch {
        /* tenta a próxima chave */
      }
    }
    return null;
  }

  assertPassword(password: string): void {
    if (password.length < MIN_PASSWORD) throw new Error(`A senha precisa ter pelo menos ${MIN_PASSWORD} caracteres`);
  }

  get(id: number): User | undefined {
    const r = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', id);
    return r ? toUser(r) : undefined;
  }

  list(): User[] {
    return this.db.all<UserRow>('SELECT * FROM users ORDER BY username').map(toUser);
  }

  byName(username: string): User | undefined {
    const r = this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username.trim());
    return r ? toUser(r) : undefined;
  }

  async setPassword(userId: number, password: string): Promise<void> {
    this.assertPassword(password);
    this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(password), userId);
    this.db.run('DELETE FROM sessions WHERE user_id = ?', userId); // trocar a senha derruba as sessões
  }

  setDisabled(userId: number, disabled: boolean): void {
    this.db.run('UPDATE users SET disabled = ? WHERE id = ?', disabled, userId);
    if (disabled) this.db.run('DELETE FROM sessions WHERE user_id = ?', userId);
  }

  delete(userId: number): void {
    this.db.run('DELETE FROM sessions WHERE user_id = ?', userId);
    this.db.run('DELETE FROM users WHERE id = ?', userId);
  }

  /** Só confere a senha (ex.: trocar senha). Não toca no MFA nem em último acesso. */
  async checkPassword(userId: number, password: string): Promise<boolean> {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE id = ?', userId);
    return !!row && row.disabled === 0 && (await verifyPassword(password, row.password_hash));
  }

  /**
   * Login. Gasta o mesmo tempo mesmo quando o usuário não existe (não revela quem existe).
   * Com MFA ligado, senha certa sem código devolve `mfaRequired` (a tela pede o código).
   */
  async login(username: string, password: string, code?: string, now = Date.now()): Promise<LoginResult> {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username.trim());
    this.dummyHash ??= hashPassword('senha-que-nunca-sera-usada');
    const ok = await verifyPassword(password, row?.password_hash ?? (await this.dummyHash));
    if (!row || !ok || row.disabled === 1) return { ok: false };
    if (row.totp_secret) {
      if (!code) return { ok: false, mfaRequired: true };
      const secret = this.openTotp(row.id, row.totp_secret);
      const step = secret === null ? null : verifyTotp(base32Decode(secret), code, now, row.totp_last_step);
      if (step === null) return { ok: false, mfaRequired: true };
      // grava o passo usado só se for maior que o último: duas tentativas simultâneas com o mesmo código não passam ambas
      if (this.db.run('UPDATE users SET totp_last_step = ? WHERE id = ? AND (totp_last_step IS NULL OR totp_last_step < ?)', step, row.id, step).changes === 0) return { ok: false, mfaRequired: true };
    }
    if (needsRehash(row.password_hash)) this.db.run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(password), row.id);
    this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', now, row.id);
    return { ok: true, user: toUser(row) };
  }

  /** Compatibilidade: login sem MFA. */
  async verifyLogin(username: string, password: string): Promise<User | null> {
    const r = await this.login(username, password);
    return r.ok ? r.user : null;
  }

  createSession(userId: number, meta: { ip?: string; userAgent?: string } = {}, now = Date.now()): { token: string; csrf: string; expiresAt: number } {
    const token = randomBytes(32).toString('base64url');
    const csrf = randomBytes(24).toString('base64url');
    const expiresAt = now + IDLE_MS;
    this.db.run('INSERT INTO sessions (id, user_id, csrf, created_at, expires_at, last_seen_at, ip, user_agent) VALUES (?,?,?,?,?,?,?,?)', sha(token), userId, csrf, now, expiresAt, now, meta.ip, meta.userAgent?.slice(0, 200));
    return { token, csrf, expiresAt };
  }

  /** Valida o cookie e renova a janela de inatividade (no máximo a cada minuto). */
  getSession(token: string | undefined, now = Date.now()): Session | null {
    if (!token) return null;
    const row = this.db.get<{ csrf: string; created_at: number; expires_at: number; last_seen_at: number } & UserRow>(
      'SELECT s.csrf, s.created_at, s.expires_at, s.last_seen_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?',
      sha(token),
    );
    if (!row || row.disabled === 1) return null;
    if (row.expires_at <= now || row.created_at + ABSOLUTE_MS <= now) {
      this.db.run('DELETE FROM sessions WHERE id = ?', sha(token));
      return null;
    }
    let expiresAt = row.expires_at;
    if (now - row.last_seen_at > 60_000) {
      expiresAt = Math.min(now + IDLE_MS, row.created_at + ABSOLUTE_MS);
      this.db.run('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?', now, expiresAt, sha(token));
    }
    return { user: toUser(row), csrf: row.csrf, expiresAt };
  }

  destroySession(token: string | undefined): void {
    if (token) this.db.run('DELETE FROM sessions WHERE id = ?', sha(token));
  }

  purgeExpired(now = Date.now()): number {
    return this.db.run('DELETE FROM sessions WHERE expires_at <= ? OR created_at + ? <= ?', now, ABSOLUTE_MS, now).changes;
  }
}

/**
 * Limita tentativas de login:
 * - mesmo usuário + IP: 5 erros → 15 min;  mesmo IP: 20 erros → 15 min;
 * - mesma CONTA vinda de qualquer IP: 10 erros em 15 min → 60 s (freia ataque distribuído sem
 *   permitir que um atacante tranque o dono da conta por muito tempo).
 */
export class LoginLimiter {
  private readonly fails = new Map<string, { n: number; first: number; lockedUntil: number }>();
  constructor(
    private readonly windowMs = 15 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Segundos até poder tentar de novo (0 = liberado). */
  retryAfter(ip: string, username: string): number {
    const t = this.now();
    const u = username.toLowerCase();
    return Math.max(this.left(`u:${ip}|${u}`, t), this.left(`ip:${ip}`, t), this.left(`acct:${u}`, t));
  }

  fail(ip: string, username: string): void {
    const u = username.toLowerCase();
    this.bump(`u:${ip}|${u}`, 5, this.windowMs);
    this.bump(`ip:${ip}`, 20, this.windowMs);
    this.bump(`acct:${u}`, 10, 60_000);
  }

  success(ip: string, username: string): void {
    this.fails.delete(`u:${ip}|${username.toLowerCase()}`);
  }

  private left(key: string, t: number): number {
    const e = this.fails.get(key);
    return e && e.lockedUntil > t ? Math.ceil((e.lockedUntil - t) / 1000) : 0;
  }

  private bump(key: string, limit: number, lockMs: number): void {
    const t = this.now();
    let e = this.fails.get(key);
    if (!e || t - e.first > this.windowMs) e = { n: 0, first: t, lockedUntil: 0 };
    e.n++;
    if (e.n >= limit) e.lockedUntil = t + lockMs;
    this.fails.set(key, e);
    if (this.fails.size > 5000) for (const [k, v] of this.fails) if (t - v.first > this.windowMs && v.lockedUntil <= t) this.fails.delete(k);
  }
}
