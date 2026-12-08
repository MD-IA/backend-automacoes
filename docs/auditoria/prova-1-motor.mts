// Rodar (na raiz do repositório): npx tsx docs/auditoria/prova-1-motor.mts   (a PoC 2 TERMINA o processo de propósito)
// PoC 1: execução "zumbi" após timeout/cancel — trava e vaga são liberadas enquanto o trabalho continua.
// PoC 2: erro do banco no finally do motor -> rejeição não tratada -> processo cai.
import { silentLogger } from '../../src/logger.js';
import { defineAutomation } from '../../src/platform/automation.js';
import { deriveKey } from '../../src/platform/crypto.js';
import { DB } from '../../src/platform/db.js';
import { Engine } from '../../src/platform/engine.js';
import { Registry } from '../../src/platform/registry.js';
import { ConnectionsStore, InstancesStore, RunsStore, StateStore } from '../../src/platform/stores.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let sideEffects = 0;
let concurrentNow = 0;
let maxConcurrentSeen = 0;

const stubborn = defineAutomation({
  id: 'teimosa',
  name: 'Ignora o sinal',
  version: '1',
  concurrency: { key: () => 'clinica-x', onConflict: 'reject' },
  timeoutMs: 100,
  async run() {
    concurrentNow++;
    maxConcurrentSeen = Math.max(maxConcurrentSeen, concurrentNow);
    for (let i = 0; i < 10; i++) {
      await sleep(50); // simula "enviar um contato ao CRM" sem olhar ctx.signal
      sideEffects++;
    }
    concurrentNow--;
  },
});

const db = new DB(':memory:');
const runs = new RunsStore(db);
const registry = new Registry();
registry.register(stubborn);
const engine = new Engine({
  runs, instances: new InstancesStore(db), connections: new ConnectionsStore(db, deriveKey('x'.repeat(32))), state: new StateStore(db), registry, log: silentLogger,
  makeHttp: () => ({ request: async () => ({ status: 200, json: {} }) }), maxConcurrent: 1,
});

const a = engine.start({ automationId: 'teimosa', trigger: 'manual' });
const fa = await a.done;
console.log(`[1] run A terminou como "${fa.status}" (${fa.error}); efeitos até agora: ${sideEffects}`);
const b = engine.start({ automationId: 'teimosa', trigger: 'manual' }); // mesma chave de concorrência: deveria dar 409
console.log(`[1] run B ACEITO com a mesma chave (esperado: ConflictError). activeRuns=${engine.activeRuns()}`);
await b.done;
await sleep(700);
console.log(`[1] efeitos colaterais após "timeout": ${sideEffects} (A continuou rodando); execuções simultâneas reais: ${maxConcurrentSeen} com MAX_CONCURRENT_RUNS=1`);

// PoC 2
process.on('exit', (c) => console.log(`[2] processo saiu com código ${c}`));
const quick = defineAutomation({ id: 'rapida', name: 'r', version: '1', async run() {} });
registry.register(quick);
const origFinish = runs.finish.bind(runs);
runs.finish = () => { throw new Error('SQLITE_FULL: database or disk is full'); };
console.log('[2] simulando disco cheio no fim de uma execução…');
engine.start({ automationId: 'rapida', trigger: 'manual' });
await sleep(200);
runs.finish = origFinish;
console.log('[2] (se você está lendo isto, o processo sobreviveu)');
