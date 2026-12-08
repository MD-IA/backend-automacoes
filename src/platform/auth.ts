import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { DB } from './db.js';

const scryptAsync = (pw: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scrypt(pw, salt, keylen, opts, (e, k) => (e ? reject(e) : resolve(k))));

const N = 16384;
const R = 8;
const P = 1;
const KEYLEN = 32;
export const MIN_PASSWORD = 10;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password.normalize('NFKC'), salt, KEYLEN, { N, r: R, p: P });
  return `scrypt:${N}:${R}:${P}:${salt.toString('base64')}:${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split(':');
  if (alg !== 'scrypt' || !n || !r || !p || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scryptAsync(password.normalize('NFKC'), Buffer.from(salt, 'base64'), expected.length, { N: Number(n), r: Number(r), p: Number(p) });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export interface User {
  id: number;
  username: string;
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
}
interface UserRow {
  id: number;
  username: string;
  password_hash: string;
  disabled: number;
  created_at: number;
  last_login_at: number | null;
}
const toUser = (r: UserRow): User => ({ id: r.id, username: r.username, disabled: r.disabled === 1, createdAt: r.created_at, lastLoginAt: r.last_login_at });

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

  constructor(private readonly db: DB) {}

  hasUsers(): boolean {
    return (this.db.get<{ n: number }>('SELECT COUNT(*) n FROM users')?.n ?? 0) > 0;
  }

  async createUser(username: string, password: string, now = Date.now()): Promise<User> {
    const name = username.trim();
    if (!/^[a-zA-Z0-9._@-]{3,64}$/.test(name)) throw new Error('Usuário inválido: 3 a 64 caracteres (letras, números, . _ @ -)');
    this.assertPassword(password);
    const r = this.db.run('INSERT INTO users (username, password_hash, created_at) VALUES (?,?,?)', name, await hashPassword(password), now);
    return this.get(r.lastInsertRowid)!;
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

  /** Confere usuário e senha. Gasta o mesmo tempo mesmo quando o usuário não existe (não revela quem existe). */
  async verifyLogin(username: string, password: string): Promise<User | null> {
    const row = this.db.get<UserRow>('SELECT * FROM users WHERE username = ?', username.trim());
    this.dummyHash ??= hashPassword('senha-que-nunca-sera-usada');
    const ok = await verifyPassword(password, row?.password_hash ?? (await this.dummyHash));
    if (!row || !ok || row.disabled === 1) return null;
    this.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', Date.now(), row.id);
    return toUser(row);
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

/** Limita tentativas de login: bloqueia por 15 min após 5 erros do mesmo usuário+IP, ou 20 do mesmo IP. */
export class LoginLimiter {
  private readonly fails = new Map<string, { n: number; first: number; lockedUntil: number }>();
  constructor(
    private readonly windowMs = 15 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Segundos até poder tentar de novo (0 = liberado). */
  retryAfter(ip: string, username: string): number {
    const t = this.now();
    return Math.max(this.left(`u:${ip}|${username.toLowerCase()}`, t), this.left(`ip:${ip}`, t));
  }

  fail(ip: string, username: string): void {
    this.bump(`u:${ip}|${username.toLowerCase()}`, 5);
    this.bump(`ip:${ip}`, 20);
  }

  success(ip: string, username: string): void {
    this.fails.delete(`u:${ip}|${username.toLowerCase()}`);
  }

  private left(key: string, t: number): number {
    const e = this.fails.get(key);
    return e && e.lockedUntil > t ? Math.ceil((e.lockedUntil - t) / 1000) : 0;
  }

  private bump(key: string, limit: number): void {
    const t = this.now();
    let e = this.fails.get(key);
    if (!e || t - e.first > this.windowMs) e = { n: 0, first: t, lockedUntil: 0 };
    e.n++;
    if (e.n >= limit) e.lockedUntil = t + this.windowMs;
    this.fails.set(key, e);
    if (this.fails.size > 5000) for (const [k, v] of this.fails) if (t - v.first > this.windowMs) this.fails.delete(k);
  }
}
