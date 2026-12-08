import { createInterface } from 'node:readline';
import { silentLogger } from './logger.js';
import { createPlatform, type Platform } from './platform/platform.js';
import { validateSchedule } from './platform/scheduler.js';
import type { RunRow } from './platform/stores.js';

/**
 * Administração por linha de comando (enquanto a interface web não existe).
 * Na VPS:  docker compose exec -it sync-contatos node dist/ctl.js <comando> [--opção=valor]
 * Sem argumentos mostra a ajuda.
 */
const HELP = `
Automações
  automations                                      lista as automações disponíveis e o que cada uma aceita

Conexões (credenciais guardadas com criptografia)
  connection:add --id=ID --system=SISTEMA --name="Nome" --keys=token[,outra] [--config='{"baseUrl":"https://..."}']
  connection:set --id=ID --keys=token              troca/adiciona segredos
  connection:list
  connection:rm  --id=ID

Instâncias (uma automação ligada a uma clínica/escopo)
  instance:add --id=ID --automation=AUTOMACAO --name="Nome" [--scope=clinica-x] [--config='{...}']
               [--connect=papel=idConexao,papel2=idConexao2] [--cron="0 8 * * *"] [--tz=America/Sao_Paulo] [--enable]
  instance:set --id=ID [--name=..] [--scope=..] [--config='{...}'] [--connect=...] [--cron=... | --cron=none] [--tz=..]
  instance:enable --id=ID      instance:disable --id=ID
  instance:show --id=ID        mostra a URL de webhook de entrada (se a automação receber webhooks)
  instance:token --id=ID       gera um novo token de webhook
  instance:list [--automation=AUTOMACAO]
  instance:rm --id=ID

Usuários da interface web
  user:add --username=NOME                         cria um usuário (a senha é pedida sem aparecer; mínimo 10 caracteres)
  user:passwd --username=NOME                      troca a senha (derruba as sessões abertas)
  user:list     user:disable --username=NOME     user:enable --username=NOME     user:rm --username=NOME

Execuções e logs
  run --instance=ID [--input='{...}']              executa agora (em primeiro plano) e mostra o resultado
  run --automation=AUTOMACAO --input='{...}'       execução avulsa
  runs [--automation=A] [--instance=ID] [--status=failed] [--all] [--limit=20]
  run:show --id=RUN [--events] [--items=failed|ok|skipped]
  logs:search "texto" [--items] [--level=error] [--automation=A]    busca nos últimos 30 dias (nome, telefone, erro…)
  purge                                            apaga agora o que passou da retenção

Segredos: o valor é pedido no terminal sem aparecer na tela (use -it), ou lido da variável CTL_SECRET_<NOME>, ex.: CTL_SECRET_TOKEN
(senhas de usuário: CTL_PASSWORD).
`;

const positional: string[] = [];
const opts: Record<string, string> = {};
for (const a of process.argv.slice(2)) {
  if (a.startsWith('--')) {
    const [k, ...v] = a.slice(2).split('=');
    opts[k!] = v.length ? v.join('=') : 'true';
  } else positional.push(a);
}
const [command, ...rest] = positional;

const need = (k: string): string => opts[k] ?? fail(`Falta --${k}`);
function fail(msg: string): never {
  console.error(`Erro: ${msg}`);
  process.exit(2);
}
const json = (k: string): Record<string, unknown> | undefined => {
  if (opts[k] === undefined) return undefined;
  try {
    const v = JSON.parse(opts[k]!);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* cai no erro */
  }
  return fail(`--${k} precisa ser um JSON objeto válido`);
};
const parseConnect = (s: string | undefined): Record<string, string> | undefined =>
  s === undefined ? undefined : Object.fromEntries(s.split(',').filter(Boolean).map((p) => { const [role, id] = p.split('='); return [role ?? '', id ?? '']; }));
const when = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—');
const dur = (r: RunRow) => (r.startedAt && r.finishedAt ? `${((r.finishedAt - r.startedAt) / 1000).toFixed(1)}s` : '—');

async function askSecret(name: string, envName?: string): Promise<string> {
  const env = process.env[envName ?? `CTL_SECRET_${name.toUpperCase().replace(/\W/g, '_')}`];
  if (env) return env;
  if (!process.stdin.isTTY) return fail(`Sem terminal interativo: use "docker compose exec -it" ou defina CTL_SECRET_${name.toUpperCase()}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const out = rl as unknown as { _writeToOutput: (s: string) => void };
  return new Promise((resolve) => {
    process.stdout.write(`Valor de "${name}" (não aparece na tela): `);
    out._writeToOutput = () => undefined; // não ecoa o que é digitado
    rl.question('', (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

async function main() {
  if (!command || command === 'help') return console.log(HELP);
  const p: Platform = await createPlatform({ log: silentLogger });
  try {
    await dispatch(p);
  } finally {
    await p.stop();
  }
}

async function dispatch(p: Platform) {
  const { registry, connections, instances, runs, engine } = p;
  switch (command) {
    case 'automations':
      for (const a of registry.list()) {
        console.log(`\n${a.id}  v${a.version}  —  ${a.name}`);
        if (a.description) console.log(`  ${a.description}`);
        const t = a.triggers;
        console.log(`  gatilhos: ${['manual', t?.schedule && 'agendamento', t?.inbound && 'webhook de entrada', t?.webhooks?.length && `webhooks avulsos (${t.webhooks.map((w) => '/webhook/' + w.path).join(', ')})`].filter(Boolean).join(' · ')}`);
        for (const [role, c] of Object.entries(a.connections ?? {})) console.log(`  conexão "${role}": ${c.systems.join(' | ')}${c.optional ? ' (opcional)' : ''}${c.description ? ' — ' + c.description : ''}`);
      }
      return;

    case 'connection:add': {
      const keys = need('keys').split(',').filter(Boolean);
      const secrets: Record<string, string> = {};
      for (const k of keys) secrets[k] = await askSecret(k);
      const c = connections.create({ id: need('id'), system: need('system'), name: need('name'), secrets, config: json('config') });
      return console.log(`Conexão "${c.id}" criada (${c.system}). Segredos guardados com criptografia: ${c.secretKeys.join(', ')}`);
    }
    case 'connection:set': {
      const secrets: Record<string, string> = {};
      for (const k of need('keys').split(',').filter(Boolean)) secrets[k] = await askSecret(k);
      connections.update(need('id'), { secrets, config: json('config') });
      return console.log('Conexão atualizada.');
    }
    case 'connection:list':
      for (const c of connections.list()) console.log(`${c.id.padEnd(28)} ${c.system.padEnd(12)} ${c.name}   [segredos: ${c.secretKeys.join(', ')}]`);
      return;
    case 'connection:rm':
      connections.delete(need('id'));
      return console.log('Conexão removida.');

    case 'instance:add': {
      const def = registry.get(need('automation')) ?? fail(`Automação "${opts.automation}" não existe (veja: automations)`);
      const cron = opts.cron && opts.cron !== 'none' ? opts.cron : undefined;
      const tz = opts.tz ?? 'America/Sao_Paulo';
      if (cron) {
        if (!def.triggers?.schedule) fail(`A automação "${def.id}" não aceita agendamento`);
        validateSchedule(cron, tz);
      }
      const connect = parseConnect(opts.connect);
      checkConnections(p, def.connections, connect);
      if (def.config) {
        const r = def.config.safeParse(json('config') ?? {});
        if (!r.success) fail(`--config inválida: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      }
      const inst = instances.create({ id: need('id'), automationId: def.id, name: need('name'), scope: opts.scope, config: json('config'), connections: connect, scheduleCron: cron, scheduleTz: tz, enabled: opts.enable === 'true' });
      console.log(`Instância "${inst.id}" criada (${inst.enabled ? 'LIGADA' : 'desligada — use instance:enable'}).`);
      return showInstance(p, inst.id);
    }
    case 'instance:set': {
      const cur = instances.get(need('id')) ?? fail('Instância não existe');
      const def = registry.get(cur.automationId)!;
      const patch: Parameters<typeof instances.update>[1] = {};
      if (opts.name) patch.name = opts.name;
      if (opts.scope) patch.scope = opts.scope;
      if (opts.config) patch.config = json('config');
      if (opts.connect !== undefined) (checkConnections(p, def.connections, parseConnect(opts.connect)), (patch.connections = parseConnect(opts.connect)));
      if (opts.tz) patch.scheduleTz = opts.tz;
      if (opts.cron) {
        patch.scheduleCron = opts.cron === 'none' ? null : opts.cron;
        if (patch.scheduleCron) validateSchedule(patch.scheduleCron, opts.tz ?? cur.scheduleTz);
      }
      instances.update(cur.id, patch);
      return showInstance(p, cur.id);
    }
    case 'instance:enable':
    case 'instance:disable':
      instances.setEnabled(need('id'), command === 'instance:enable');
      return showInstance(p, opts.id!);
    case 'instance:token':
      instances.rotateToken(need('id'));
      return showInstance(p, opts.id!);
    case 'instance:show':
      return showInstance(p, need('id'));
    case 'instance:list':
      for (const i of instances.list({ automationId: opts.automation })) console.log(`${i.enabled ? '●' : '○'} ${i.id.padEnd(26)} ${i.automationId.padEnd(24)} ${(i.scope ?? '').padEnd(18)} ${i.scheduleCron ? `cron "${i.scheduleCron}" (${i.scheduleTz})` : ''}  ${i.name}`);
      return;
    case 'instance:rm':
      instances.delete(need('id'));
      return console.log('Instância removida (o histórico de execuções permanece até a retenção).');

    case 'user:add': {
      const username = need('username');
      const pw = await askSecret('senha', 'CTL_PASSWORD');
      const again = process.env.CTL_PASSWORD ? pw : await askSecret('senha (de novo)', 'CTL_PASSWORD');
      if (pw !== again) fail('As senhas não conferem');
      const u = await p.auth.createUser(username, pw).catch((e: unknown) => fail(e instanceof Error ? e.message.replace(/UNIQUE.*/, 'Esse usuário já existe') : String(e)));
      return console.log(`Usuário "${u.username}" criado. Entre pela interface web com ele.`);
    }
    case 'user:passwd': {
      const u = p.auth.byName(need('username')) ?? fail('Usuário não existe');
      const pw = await askSecret('nova senha', 'CTL_PASSWORD');
      const again = process.env.CTL_PASSWORD ? pw : await askSecret('nova senha (de novo)', 'CTL_PASSWORD');
      if (pw !== again) fail('As senhas não conferem');
      await p.auth.setPassword(u.id, pw).catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)));
      return console.log('Senha trocada. As sessões abertas desse usuário foram encerradas.');
    }
    case 'user:list':
      for (const u of p.auth.list()) console.log(`${u.disabled ? '○' : '●'} ${u.username.padEnd(24)} criado: ${when(u.createdAt)}   último acesso: ${when(u.lastLoginAt)}${u.disabled ? '   (desativado)' : ''}`);
      if (!p.auth.list().length) console.log('Nenhum usuário. Crie o primeiro: user:add --username=seu-usuario');
      return;
    case 'user:disable':
    case 'user:enable': {
      const u = p.auth.byName(need('username')) ?? fail('Usuário não existe');
      p.auth.setDisabled(u.id, command === 'user:disable');
      return console.log(command === 'user:disable' ? 'Usuário desativado (sessões encerradas).' : 'Usuário reativado.');
    }
    case 'user:rm': {
      const u = p.auth.byName(need('username')) ?? fail('Usuário não existe');
      p.auth.delete(u.id);
      return console.log('Usuário removido.');
    }

    case 'run': {
      const instanceId = opts.instance;
      const automationId = instanceId ? instances.get(instanceId)?.automationId ?? fail('Instância não existe') : need('automation');
      if (instanceId && !opts.force && runs.list({ instanceId, status: ['queued', 'running'] }).length) fail('Já há uma execução em andamento desta instância (o servidor está rodando uma?). Use --force para ignorar.');
      const { run, done } = engine.start({ automationId, instanceId, trigger: 'manual', input: json('input') });
      console.log(`Execução ${run.id} iniciada…`);
      const final = await done;
      printRun(final);
      process.exitCode = final.status === 'ok' || final.status === 'ignored' ? 0 : 1;
      return;
    }
    case 'runs': {
      const list = runs.list({ automationId: opts.automation, instanceId: opts.instance, status: opts.status as RunRow['status'] | undefined, hideIgnored: opts.all !== 'true', limit: Number(opts.limit ?? 20) });
      for (const r of list) console.log(`${when(r.createdAt)}  ${r.status.padEnd(11)} ${r.automationId.padEnd(24)} ${(r.scope ?? r.instanceId ?? '').padEnd(18)} ${dur(r).padStart(8)}  itens ✔${r.itemsOk} ✖${r.itemsFailed} ↷${r.itemsSkipped}  ${r.id}${r.error ? `  ⚠ ${r.error.slice(0, 70)}` : ''}`);
      if (!list.length) console.log('Nenhuma execução encontrada.');
      return;
    }
    case 'run:show': {
      const r = runs.get(need('id')) ?? fail('Execução não encontrada');
      printRun(r);
      if (opts.events === 'true') for (const e of runs.events(r.id, { limit: 2000 })) console.log(`${new Date(e.ts).toISOString().slice(11, 19)} ${e.level.toUpperCase().padEnd(5)} ${e.kind.padEnd(6)} ${e.message}${e.data ? '  ' + JSON.stringify(e.data).slice(0, 300) : ''}`);
      if (opts.items) for (const i of runs.items(r.id, { status: opts.items as 'ok' | 'failed' | 'skipped', limit: 2000 })) console.log(`${i.status.padEnd(7)} ${i.key.padEnd(14)} ${(i.label ?? '').padEnd(30)} ${i.detail ?? ''} ${i.error ? '⚠ ' + i.error : ''}`);
      return;
    }
    case 'logs:search': {
      const text = rest.join(' ') || fail('Informe o texto a buscar');
      if (opts.items === 'true') {
        for (const i of runs.searchItems(text, { automationId: opts.automation })) console.log(`${when(i.ts)}  ${i.status.padEnd(7)} ${i.key.padEnd(12)} ${(i.label ?? '').padEnd(28)} ${i.detail ?? ''} ${i.error ? '⚠ ' + i.error : ''}  run:${i.runId}`);
      } else {
        for (const e of runs.searchEvents(text, { automationId: opts.automation, level: opts.level as 'error' | undefined })) console.log(`${when(e.ts)}  ${e.level.toUpperCase().padEnd(5)} ${e.automationId.padEnd(22)} ${e.message}  run:${e.runId}`);
      }
      return;
    }
    case 'purge':
      return console.log('Apagado:', p.purge());
    default:
      return fail(`Comando desconhecido: ${command}\n${HELP}`);
  }
}

function checkConnections(p: Platform, req: Record<string, { systems: string[]; optional?: boolean }> | undefined, connect: Record<string, string> | undefined) {
  for (const [role, id] of Object.entries(connect ?? {})) {
    const need = req?.[role] ?? fail(`A automação não tem o papel de conexão "${role}"`);
    const c = p.connections.getPublic(id) ?? fail(`Conexão "${id}" não existe (veja: connection:list)`);
    if (!need.systems.includes(c.system)) fail(`Conexão "${id}" é "${c.system}", mas "${role}" aceita: ${need.systems.join(', ')}`);
  }
}

function showInstance(p: Platform, id: string) {
  const i = p.instances.get(id) ?? fail('Instância não existe');
  const def = p.registry.get(i.automationId);
  console.log(`\n${i.enabled ? '● LIGADA' : '○ desligada'}  ${i.id}  (${i.automationId})  ${i.name}`);
  console.log(`  escopo: ${i.scope ?? '—'}   config: ${JSON.stringify(i.config)}   conexões: ${JSON.stringify(i.connections)}`);
  console.log(`  agendamento: ${i.scheduleCron ? `"${i.scheduleCron}" (${i.scheduleTz}) — próxima: ${when(i.nextRunAt)}` : 'nenhum'}`);
  if (def?.triggers?.inbound) console.log(`  webhook de entrada: POST https://<seu-dominio>/hooks/${i.id}/${i.webhookToken}\n  (o token é a senha deste webhook: não compartilhe; troque com instance:token)`);
}

function printRun(r: RunRow) {
  console.log(`\n${r.status.toUpperCase()}  ${r.automationId}@${r.automationVersion}  ${r.id}`);
  console.log(`  gatilho: ${r.trigger}   escopo: ${r.scope ?? '—'}   início: ${when(r.startedAt)}   duração: ${dur(r)}`);
  console.log(`  itens: ✔${r.itemsOk} ✖${r.itemsFailed} ↷${r.itemsSkipped}`);
  if (r.error) console.log(`  erro: ${r.error}`);
  if (r.summary) console.log(`  resumo: ${JSON.stringify(r.summary).slice(0, 600)}`);
}

await main();
