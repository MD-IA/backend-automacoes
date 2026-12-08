/**
 * Migrações do banco, em ordem. NUNCA edite uma já publicada: acrescente uma nova.
 * Datas em milissegundos (epoch). Textos JSON ficam em colunas TEXT.
 */
export const MIGRATIONS: string[] = [
  // 1 — base da plataforma
  `
  CREATE TABLE connections (
    id TEXT PRIMARY KEY,
    system TEXT NOT NULL,
    name TEXT NOT NULL,
    secrets_enc BLOB NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE instances (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    name TEXT NOT NULL,
    scope TEXT,
    enabled INTEGER NOT NULL DEFAULT 0,
    config TEXT NOT NULL DEFAULT '{}',
    connections TEXT NOT NULL DEFAULT '{}',
    schedule_cron TEXT,
    schedule_tz TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    next_run_at INTEGER,
    webhook_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX instances_automation ON instances(automation_id);

  CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    automation_version TEXT,
    instance_id TEXT,
    scope TEXT,
    trigger_type TEXT NOT NULL,
    status TEXT NOT NULL,
    input TEXT,
    summary TEXT,
    error TEXT,
    progress TEXT,
    items_ok INTEGER NOT NULL DEFAULT 0,
    items_failed INTEGER NOT NULL DEFAULT 0,
    items_skipped INTEGER NOT NULL DEFAULT 0,
    parent_run_id TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX runs_created ON runs(created_at);
  CREATE INDEX runs_automation ON runs(automation_id, created_at);
  CREATE INDEX runs_status ON runs(status, created_at);
  CREATE INDEX runs_scope ON runs(scope, created_at);
  CREATE INDEX runs_instance ON runs(instance_id, created_at);

  CREATE TABLE run_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    kind TEXT NOT NULL,
    step TEXT,
    message TEXT NOT NULL,
    data TEXT
  );
  CREATE INDEX run_events_run ON run_events(run_id, id);
  CREATE INDEX run_events_ts ON run_events(ts);
  CREATE VIRTUAL TABLE events_fts USING fts5(message, data, tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER run_events_ai AFTER INSERT ON run_events BEGIN
    INSERT INTO events_fts(rowid, message, data) VALUES (new.id, new.message, COALESCE(new.data, ''));
  END;
  CREATE TRIGGER run_events_ad AFTER DELETE ON run_events BEGIN
    DELETE FROM events_fts WHERE rowid = old.id;
  END;

  CREATE TABLE run_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    item_key TEXT NOT NULL,
    status TEXT NOT NULL,
    label TEXT,
    detail TEXT,
    error TEXT
  );
  CREATE INDEX run_items_run ON run_items(run_id, status);
  CREATE INDEX run_items_key ON run_items(item_key);
  CREATE INDEX run_items_ts ON run_items(ts);
  CREATE VIRTUAL TABLE items_fts USING fts5(item_key, label, detail, error, tokenize = 'unicode61 remove_diacritics 2');
  CREATE TRIGGER run_items_ai AFTER INSERT ON run_items BEGIN
    INSERT INTO items_fts(rowid, item_key, label, detail, error)
    VALUES (new.id, new.item_key, COALESCE(new.label, ''), COALESCE(new.detail, ''), COALESCE(new.error, ''));
  END;
  CREATE TRIGGER run_items_ad AFTER DELETE ON run_items BEGIN
    DELETE FROM items_fts WHERE rowid = old.id;
  END;

  CREATE TABLE inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    instance_id TEXT NOT NULL,
    idempotency_key TEXT,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    run_id TEXT,
    received_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE UNIQUE INDEX inbox_idempotency ON inbox(instance_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
  CREATE INDEX inbox_pending ON inbox(status, next_attempt_at);
  CREATE INDEX inbox_received ON inbox(received_at);

  -- Memória das automações (ex.: "agendamento X já foi avisado"). NÃO expira com a retenção dos logs.
  CREATE TABLE state (
    owner TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, key)
  );
  `,

  // 2 — usuários e sessões da interface web
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_login_at INTEGER
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    csrf TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    ip TEXT,
    user_agent TEXT
  );
  CREATE INDEX sessions_user ON sessions(user_id);
  CREATE INDEX sessions_expires ON sessions(expires_at);
  `,

  // 3 — fim das "instâncias": cada automação tem UMA configuração e UM webhook de entrada próprio.
  // A tabela `instances` e a coluna `runs.instance_id` ficam como estão (legado, ninguém mais lê): nada é apagado.
  // Só migra automações que tinham exatamente 1 instância; com várias não dá para saber qual vale, então ficam com o padrão.
  `
  CREATE TABLE automation_settings (
    automation_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    config TEXT NOT NULL DEFAULT '{}',
    connections TEXT NOT NULL DEFAULT '{}',
    schedule_cron TEXT,
    schedule_tz TEXT NOT NULL DEFAULT 'America/Sao_Paulo',
    next_run_at INTEGER,
    webhook_token TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO automation_settings (automation_id, enabled, config, connections, schedule_cron, schedule_tz, webhook_token, created_at, updated_at)
    SELECT automation_id, enabled, config, connections, schedule_cron, schedule_tz, webhook_token, created_at, updated_at
    FROM instances
    WHERE automation_id IN (SELECT automation_id FROM instances GROUP BY automation_id HAVING COUNT(*) = 1);

  ALTER TABLE inbox RENAME COLUMN instance_id TO automation_id;
  UPDATE OR IGNORE inbox SET automation_id = COALESCE((SELECT i.automation_id FROM instances i WHERE i.id = inbox.automation_id), automation_id);

  UPDATE OR IGNORE state SET owner = (SELECT i.automation_id || ':' || COALESCE(i.scope, '-') FROM instances i WHERE i.id = state.owner)
    WHERE owner IN (SELECT id FROM instances);
  `,
];
