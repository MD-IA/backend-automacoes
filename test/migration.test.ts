import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DB } from '../src/platform/db.js';
import { MIGRATIONS } from '../src/platform/migrations.js';
import { InboxStore, SettingsStore, StateStore } from '../src/platform/stores.js';

/** Banco como estava antes do fim das instâncias (só as migrações 1 e 2), com dados dentro. */
function legacyDb(path: string) {
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL;');
  for (let i = 0; i < 2; i++) raw.exec(MIGRATIONS[i]!);
  raw.exec('PRAGMA user_version = 2');
  const inst = raw.prepare('INSERT INTO instances (id, automation_id, name, scope, enabled, config, connections, schedule_cron, schedule_tz, webhook_token, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  // "sozinha" tem UMA instância; "ping-http" tem DUAS (não dá para saber qual vale)
  inst.run('sync-unica', 'sozinha', 'Única', 'clinica-u', 0, '{"modo":"b"}', '{"crm":"crm-u"}', '0 6 * * *', 'America/Cuiaba', 'a'.repeat(48), 1, 2);
  inst.run('ping-a', 'ping-http', 'A', null, 1, '{"url":"https://a.test"}', '{}', null, 'America/Sao_Paulo', 'b'.repeat(48), 1, 2);
  inst.run('ping-b', 'ping-http', 'B', null, 1, '{"url":"https://b.test"}', '{}', null, 'America/Sao_Paulo', 'c'.repeat(48), 1, 2);
  const ib = raw.prepare('INSERT INTO inbox (instance_id, idempotency_key, payload, status, received_at, next_attempt_at) VALUES (?,?,?,?,?,?)');
  ib.run('sync-unica', 'm1', '{}', 'done', 10, 10);
  ib.run('ping-a', 'dup', '{}', 'done', 10, 10);
  ib.run('ping-b', 'dup', '{}', 'done', 11, 11); // mesma chave em instâncias diferentes: vira colisão na automação
  const st = raw.prepare('INSERT INTO state (owner, key, value, updated_at) VALUES (?,?,?,?)');
  st.run('sync-unica', 'ultimo', '"ontem"', 5);
  st.run('adhoc:sozinha:-', 'x', '1', 5); // estado de outra origem não é tocado
  raw.close();
}

test('migração 3: instâncias → configuração por automação (só as com exatamente 1), inbox e estado remapeados, legado intacto', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-'));
  try {
    const path = join(dir, 'app.db');
    legacyDb(path);
    const db = new DB(path);
    const settings = new SettingsStore(db);

    const u = settings.get('sozinha')!;
    assert.deepEqual([u.enabled, u.config, u.connections, u.scheduleCron, u.scheduleTz, u.webhookToken], [false, { modo: 'b' }, { crm: 'crm-u' }, '0 6 * * *', 'America/Cuiaba', 'a'.repeat(48)]);
    assert.equal(settings.get('ping-http'), undefined, 'com várias instâncias não migra');
    const novo = settings.ensure('ping-http');
    assert.deepEqual([novo.enabled, novo.config, novo.connections, novo.scheduleCron], [true, {}, {}, null], 'padrão limpo');
    assert.ok(!['b'.repeat(48), 'c'.repeat(48)].includes(novo.webhookToken));

    const inbox = new InboxStore(db);
    assert.equal(inbox.list({ automationId: 'sozinha' }).length, 1, 'inbox.instance_id → automation_id');
    assert.equal(inbox.list({ automationId: 'ping-http' }).length, 1, 'colisão de chave: uma remapeada, a outra fica com o id antigo (UPDATE OR IGNORE)');
    assert.equal(inbox.count(), 3, 'nenhuma entrada foi perdida');

    const state = new StateStore(db);
    assert.equal(state.get('sozinha:clinica-u', 'ultimo'), 'ontem', 'state.owner = automação:escopo da instância');
    assert.equal(state.get('adhoc:sozinha:-', 'x'), 1);

    const instances = db.all<{ id: string }>('SELECT id FROM instances ORDER BY id').map((r) => r.id);
    assert.deepEqual(instances, ['ping-a', 'ping-b', 'sync-unica'], 'tabela legada intacta');
    assert.equal(Number((db.raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), MIGRATIONS.length);
    db.close();

    const again = new DB(path); // reabrir não migra de novo nem perde nada
    assert.equal(new SettingsStore(again).get('sozinha')!.webhookToken, 'a'.repeat(48));
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('banco novo (sem legado): migração 3 roda vazia e as automações nascem sob demanda', () => {
  const db = new DB(':memory:');
  assert.deepEqual(new SettingsStore(db).list(), []);
  db.close();
});
