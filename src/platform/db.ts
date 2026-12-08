import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.js';

type SqlValue = string | number | bigint | null | Uint8Array;

/** node:sqlite só aceita string/number/null/bytes: converte undefined, boolean e objetos. */
export function bind(v: unknown): SqlValue {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Uint8Array || typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
  return JSON.stringify(v);
}

/**
 * Pequeno invólucro do SQLite embutido no Node (sem dependência nativa):
 * cache de statements, tipos nos resultados e transações.
 * Todo o resto da plataforma só fala com esta classe, então trocar o banco depois é barato.
 */
export class DB {
  readonly raw: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private inTx = false;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    // WAL + NORMAL: commit sem fsync (durável contra queda do PROCESSO; em queda de energia pode perder os últimos ms).
    // journal_size_limit: o WAL volta a encolher depois de uma limpeza grande. cache/mmap/temp_store: menos E/S.
    this.raw.exec(
      'PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;' +
        'PRAGMA journal_size_limit = 67108864; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -32000;' +
        (path === ':memory:' ? '' : 'PRAGMA mmap_size = 268435456;'),
    );
    this.migrate();
    this.optimize(true);
  }

  /** Estatísticas do planejador de consultas (barato; recomendado ao abrir e periodicamente). */
  optimize(onOpen = false): void {
    try {
      this.raw.exec(onOpen ? 'PRAGMA optimize = 0x10002' : 'PRAGMA optimize');
    } catch {
      /* best-effort */
    }
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  all<T>(sql: string, ...params: unknown[]): T[] {
    return this.stmt(sql).all(...params.map(bind)) as unknown as T[];
  }

  get<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.stmt(sql).get(...params.map(bind)) as unknown as T | undefined;
  }

  /** Percorre o resultado sem carregar tudo na memória (CSV grande, por exemplo). */
  *iterate<T>(sql: string, ...params: unknown[]): Generator<T> {
    // statement próprio: um iterador aberto não pode compartilhar o statement do cache
    yield* this.raw.prepare(sql).iterate(...params.map(bind)) as unknown as Iterable<T>;
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastInsertRowid: number } {
    const r = this.stmt(sql).run(...params.map(bind));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /** Transação simples (sem aninhamento): tudo ou nada. */
  tx<T>(fn: () => T): T {
    if (this.inTx) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const out = fn();
      this.raw.exec('COMMIT');
      return out;
    } catch (e) {
      this.raw.exec('ROLLBACK');
      throw e;
    } finally {
      this.inTx = false;
    }
  }

  close(): void {
    this.cache.clear();
    this.raw.close();
  }

  private migrate(): void {
    const current = Number((this.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (current === 0) this.raw.exec('PRAGMA auto_vacuum = INCREMENTAL'); // só vale antes de criar as tabelas
    for (let i = current; i < MIGRATIONS.length; i++) {
      this.tx(() => {
        this.raw.exec(MIGRATIONS[i]!);
        this.raw.exec(`PRAGMA user_version = ${i + 1}`);
      });
    }
  }
}

/** Texto do usuário -> consulta FTS5 segura (tokens com prefixo, todos obrigatórios). Ex.: "(38) 99956-6564" */
export function ftsQuery(text: string): string | null {
  const tokens = text.match(/[\p{L}\p{N}]+/gu);
  if (!tokens || tokens.length === 0) return null;
  const all = tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' ');
  // Telefone/CPF digitado com máscara, "(38) 99956-6564": procura também os dígitos colados, como ficam guardados
  const digits = text.replace(/\D/g, '');
  if (/^[\d\s().+\-/]+$/.test(text.trim()) && digits.length >= 6 && tokens.length > 1) return `("${digits}"*) OR (${all})`;
  return all;
}
