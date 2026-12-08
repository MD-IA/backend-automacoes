// Mede custo de armazenamento, busca e limpeza do SQLite com 100 mil itens. Rodar: npx tsx docs/auditoria/prova-3-sqlite.mts
import { statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DB } from '../../src/platform/db.js';
import { RunsStore, InboxStore, purgeOlderThan } from '../../src/platform/stores.js';
const path = join(tmpdir(), `auditoria-bench-${process.pid}.db`);
rmSync(path, { force: true }); rmSync(path + '-wal', { force: true });
const db = new DB(path);
const runs = new RunsStore(db);
const N = 100_000;
const old = Date.now() - 40 * 86_400_000;
runs.create({ id: 'r1', automationId: 'a', trigger: 'manual', now: old });
runs.finish('r1', { status: 'ok', itemsOk: N, itemsFailed: 0, itemsSkipped: 0, now: old });
let t = performance.now();
for (let i = 0; i < N; i++) {
  runs.addItem({ runId: 'r1', key: String(100000 + i), status: 'ok', label: `Maria Aparecida da Silva ${i}`, detail: `3899956${String(i).padStart(4, '0')} · CPF 123456789${i % 100}`, ts: old });
  if (i % 50 === 0) runs.addEvent({ runId: 'r1', level: 'info', kind: 'http', message: `POST api.crm.infinitegear.app/core/v1/contact → 200 (180ms)`, data: { method: 'POST', url: 'https://api.crm.infinitegear.app/core/v1/contact', status: 200, ms: 180 }, ts: old });
}
const insertMs = performance.now() - t;
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
const size = statSync(path).size;
const fts = db.get<{ n: number }>("SELECT SUM(pgsize) n FROM dbstat WHERE name LIKE 'items_fts%'")?.n;
const items = db.get<{ n: number }>("SELECT SUM(pgsize) n FROM dbstat WHERE name LIKE 'run_items%'")?.n;
t = performance.now();
const found = runs.searchItems('maria', { limit: 100 });
const searchMs = performance.now() - t;
t = performance.now();
const brk = db.all<{ name: string; n: number }>('SELECT name, SUM(pgsize) n FROM dbstat GROUP BY name ORDER BY n DESC LIMIT 8');
console.log('maiores estruturas (MB):', JSON.stringify(brk.map((r) => [r.name, +(r.n / 1e6).toFixed(1)])));
t = performance.now();
const p = purgeOlderThan(db, runs, new InboxStore(db), 30);
const purgeMs = performance.now() - t;
console.log(JSON.stringify({ itens: N, insertSeg: +(insertMs / 1000).toFixed(1), porItemMs: +(insertMs / N).toFixed(3), bancoMB: +(size / 1e6).toFixed(1), ftsItensMB: fts && +(fts / 1e6).toFixed(1), tabelaItensMB: items && +(items / 1e6).toFixed(1), buscaTermoComumMs: Math.round(searchMs), resultados: found.length, purgeBloqueandoEventLoopMs: Math.round(purgeMs), apagados: p }));
db.close();
for (const f of [path, path + '-wal', path + '-shm']) rmSync(f, { force: true });
