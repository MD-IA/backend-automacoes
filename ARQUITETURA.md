# Arquitetura — plataforma de automações

Um servidor único (Node + SQLite) que roda **várias automações independentes**, com agendamento, webhooks de entrada,
credenciais criptografadas e **logs pesquisáveis de 30 dias**. A plataforma não conhece nenhuma automação específica:
"Sincronizar pacientes" é só a primeira pasta em `src/automations/`.

```
 Gatilhos                      PLATAFORMA (src/platform)                         Armazenamento
 ───────────                   ──────────────────────────────────────────         ──────────────────
 Painel  POST /webhook/*  ──►  Registro de automações (descobre as pastas)
 CRM     POST /hooks/…    ──►  Fila de entrada DURÁVEL (grava antes de responder) ─► inbox
 Agendador (cron+fuso)    ──►  Motor de execução                                     runs
Interface web / ctl ────►   • valida entrada (zod) e config da instância         run_events (+busca FTS)
                                • trava por chave NO BANCO (dono + heartbeat)        run_items  (+busca FTS)
                                • limite global, timeout, cancelar entre processos   state      (não expira)
                                • desligar com graça, recolher órfãs, alertas        fingerprints · effects
                               Contexto (ctx) entregue a cada automação:             connections (AES-256-GCM + AAD)
                                 log · step · http · item · progress · state         instances · users · audit_log
                                 connection · sleep · once · fingerprints            SQLite em /data (volume)
 src/automations/<id>/index.ts  ◄─ plugam aqui:  sincronizar-pacientes · ping-http · (as próximas)
 src/integrations/               clientes de sistemas externos, reutilizados pelas automações (prontuários, InfiniteCRM…)
```

## Três conceitos

| Conceito | O que é | Onde vive |
|---|---|---|
| **Automação** | Código TypeScript com `defineAutomation({...})` | `src/automations/<id>/` |
| **Instância** | Uma automação ligada a uma clínica/escopo: config, conexões, agendamento, ligada/desligada | banco (`instances`) |
| **Conexão** | Credencial criptografada de um sistema externo (Feegow, InfiniteCRM…) | banco (`connections`) |

Uma automação diz *o que faz* e *o que precisa*; a instância diz *para quem, quando e com quais credenciais*.

## Contrato de uma automação

```ts
export default defineAutomation({
  id: 'minha-automacao',            // estável; vira chave no banco
  name: 'Nome para a interface',
  version: '1.0.0',                 // suba ao mudar o comportamento (fica em cada execução)
  input:  z.object({ ... }),        // valida QUALQUER gatilho (e vai gerar o formulário "Executar agora")
  config: z.object({ ... }),        // valida a configuração de cada instância
  secretInputs: ['api_token'],      // campos da entrada que são segredos (nunca vão ao banco/logs)
  connections: { crm: { systems: ['infinitecrm'] } },       // credenciais por papel
  scopeOf: (input, config) => input.conta_id,                // escopo (clínica) quando a instância não define
  concurrency: { key: (i) => i.scope ?? 'x', onConflict: 'reject' | 'queue' },
  timeoutMs: 3600_000,
  triggers: {
    schedule: true,                                           // aceita cron por instância
    inbound: { idempotencyKey: (body) => body.messageId },    // webhook de entrada em /hooks/<instância>/<token>
    webhooks: [{ path: 'meu-caminho', map: (body) => body }], // POST /webhook/<path> (segredo global), ex.: o Painel
  },
  async run(ctx) {
    const crm = ctx.connection('crm');                        // { system, secrets: { token }, config }
    await ctx.step('Buscar dados', async () => {
      const r = await ctx.http.request({ url: '...' });       // CADA chamada fica registrada no log
    });
    ctx.item('id-123', 'ok' | 'failed' | 'skipped', { label: 'Maria', detail: '38999…', error: '…' }); // pesquisável
    ctx.progress(feitos, total);
    ctx.state.set('ultimo', agora);                           // memória que NÃO expira com os logs

    // Efeito que NÃO pode repetir (ex.: mandar WhatsApp): no máximo 1 vez por chave, mesmo com retry/reinício.
    // Se o processo morreu no meio (incerto se foi), por padrão NÃO repete; { onUncertain: 'retry' } repete.
    const r = await ctx.once(`whatsapp:${agendamento.id}:confirmacao`, () => enviarWhatsApp(...));
    if (!r.ran) ctx.log.info('já enviado antes', { incerto: r.uncertain });

    // Envio incremental: lembra o hash do que já foi enviado de cada item (por namespace)
    const memoria = ctx.fingerprints('crm-clinica-x');        // { load(): Map<chave,{hash,at}>, set(chave, hash), clear() }

    return { status: 'ok' | 'partial' | 'ignored' | 'failed', summary: { enviados: 10 }, error: 'motivo, se failed' };
  },
});
```

### O que a plataforma faz por você
- **Logs automáticos**: linha do tempo (etapas e duração), todas as chamadas HTTP (método, host, status, tempo, tentativas, corpo da
  requisição e da resposta **quando dá erro**), itens e resumo. `ctx.newHttp({ logSuccess: false })` para laços com milhares de chamadas.
- **Censura de segredos**: campos `secretInputs`, segredos de Conexões lidas, e qualquer campo chamado `token`, `authorization`, `senha`,
  `api_key`… somem de entrada, logs, resumo e URLs (`[censurado]`). Os dados de pacientes **aparecem completos** (decisão do projeto).
- **Robustez**: validação antes de rodar, timeout que vale mesmo se a automação ignora o sinal, cancelamento, concorrência por chave,
  limite global (`MAX_CONCURRENT_RUNS`), desligamento gracioso e recuperação após reinício.
- **Trava no banco**: a chave de concorrência é reservada numa transação `BEGIN IMMEDIATE` com o dono (`host:pid:aleatório`) e um
  *heartbeat* a cada 10 s. Servidor e `ctl run` respeitam a mesma trava; se o dono morre, a execução é recolhida como `interrompido`
  (no boot, se o pid não existe mais, ou em até ~90 s sem *heartbeat*). A trava e a vaga só são liberadas quando o código da
  automação **realmente** terminou (timeout/cancelar só pedem para parar).
- **Alertas**: fim de execução `failed`/`interrupted`/parcial relevante, entrada da fila que esgotou tentativas, instância agendada
  sem sucesso há 2 períodos, disco e *event loop* (`src/platform/alerts.ts`; `ALERT_WEBHOOK_URL`).
- **Resultado `ignored`**: use quando não havia nada a fazer (ex.: mensagem de quem não é paciente). Fica fora das listas por padrão.

## Gatilhos

| Gatilho | Como | Garantias |
|---|---|---|
| **Painel / avulso** | `POST /webhook/<caminho>` ou `/sync` com `x-webhook-secret` | 202 + `jobId`; 409 se já há execução da mesma chave; `GET /jobs/<id>` |
| **Webhook de entrada** | `POST /hooks/<instância>` com header `x-webhook-token` (ou `/hooks/<instância>/<token>`) | grava no banco **antes** de responder 200/202; repetição (mesma `idempotencyKey`) é ignorada; falhou → tenta de novo (3×, espera crescente); instância desligada → 200 e fica registrado como ignorado |
| **Agendamento** | cron de 5 campos + fuso, por instância | próximo horário gravado no banco; execuções perdidas com o servidor fora **não** são recuperadas em lote; se a anterior ainda roda, o disparo vira "ignorado" visível |
| **Manual** | botão "Executar agora" na interface (perfil operador ou admin) ou `ctl run` | mesma trava do servidor; Ctrl+C cancela com segurança |

## Dados (SQLite, `DATA_DIR/app.db`, modo WAL)

`connections` · `instances` · `runs` · `run_events` (+`events_fts`) · `run_items` (+`items_fts`) · `inbox` · `state` ·
`fingerprints` (o que já foi enviado; expira em 180 dias sem uso) · `effects` (`ctx.once`) · `users` · `sessions` · `audit_log` (365 dias).
Os índices FTS são de **conteúdo externo** (não duplicam o texto). A limpeza roda em lotes de 2 000 linhas cedendo o *event loop*.
A busca de texto ignora acentos e maiúsculas e entende telefone com máscara (`(38) 99956-6564` acha `38999566564`).
**Retenção**: a cada 6 h apaga `runs`, `run_events`, `run_items` e `inbox` com mais de `RETENTION_DAYS` (30). `state` e
`connections`/`instances` **nunca** expiram. Execuções em andamento nunca são apagadas.
Migrações em `src/platform/migrations.ts` (nunca edite uma antiga; acrescente).

## Segurança

- Conexões: AES-256-GCM com chave derivada de `APP_SECRET_KEY`, amarradas ao id da conexão (AAD) e com o id da chave gravado ao lado
  (perdeu a chave = perdeu as credenciais; guarde uma cópia). Rotação: `APP_SECRET_KEY_PREVIOUS` + `ctl key:rotate`.
- URL do CRM nas Conexões só para hosts em `CRM_ALLOWED_HOSTS` (o token não pode ser desviado). Automações que chamam URLs configuráveis
  usam `blockPrivateNetwork: true` (bloqueia rede interna, inclusive via DNS) e `redirect: 'manual'`.
- Nada de token em texto claro no arquivo do banco, no WAL, nos eventos ou no stdout (testado).
- `/hooks/*` autentica pelo token da instância (404 igual para instância inexistente ou token errado); as demais rotas pelo `WEBHOOK_SECRET`.
- **Interface web** (`web/`, React + Vite + Tailwind, servida pelo mesmo servidor em `dist/web`): login com usuário e senha (scrypt),
  MFA TOTP opcional (`ctl user:mfa`), sessão por cookie `__Host-sid` `HttpOnly` + `SameSite=Strict` + `Secure` em HTTPS, token CSRF em
  toda mutação, `Origin`/`Sec-Fetch-Site` conferidos, bloqueio de tentativas (por IP e por conta), cabeçalhos de segurança (CSP,
  `X-Frame-Options`, HSTS no Caddy…). IP real só por proxies confiáveis (`TRUSTED_PROXIES`). **Perfis**: `admin` (tudo), `operator`
  (executa, cancela, liga/desliga), `viewer` (só leitura, dados de pacientes mascarados). Toda ação relevante vai para `audit_log`.
  Os usuários são criados só pelo terminal (`ctl user:add --role=...`): não há cadastro pela web.

## Limitações conhecidas (v1)

- **Uma instância do servidor** (SQLite). A trava já fica no banco, mas escalar para vários servidores exigiria Postgres.
- Tudo roda **no mesmo processo**: uma automação que trave a CPU atrasa as demais (timeouts e cancelamento mitigam). Isolar por
  processo é possível depois sem mudar o contrato.
- **Deploy no meio de uma execução longa a interrompe** (vira `interrompido`; entradas de webhook voltam para a fila sem gastar
  tentativa). Automações incrementais (`ctx.fingerprints`) retomam naturalmente de onde pararam.
- A imagem usa **Node 24 LTS**; o CI testa também no 22. `node:sqlite` fica isolado em `src/platform/db.ts`.

## Como criar uma automação nova

1. `src/automations/<id>/index.ts` com `defineAutomation` (use `ping-http` como modelo mínimo).
2. Clientes de sistemas externos reutilizáveis em `src/integrations/` (não dentro da automação).
3. Testes com a rede simulada (veja `test/sync-automation.test.ts` e `test/platform-engine.test.ts`).
4. `docker compose up -d --build`; depois cadastre a instância com `ctl instance:add …` (ver `DEPLOY.md`).

## API da interface (`/api`, cookie de sessão)

`/api/login|logout|me|status` · `/api/overview` · `/api/automations` (com JSON Schema de entrada e config, usado para gerar formulários) ·
`/api/instances` (+ `enable`, `disable`, `rotate-token`, `run`) · `/api/connections` (nunca devolve segredos) ·
`/api/runs` (filtros + paginação) · `/api/runs/:id` (`events`, `items`, `items.csv` em fluxo, `errors` agrupados em SQL, `cancel`) ·
`/api/search` · `/api/inbox` · `/api/audit` (admin).
O andamento ao vivo é por atualização periódica e **incremental** (`after=<último id>`, a cada 2 s enquanto a execução roda); não há SSE.
Saúde: `GET /health` (processo vivo) e `GET /health/ready` (banco aceita escrita + agendador girando; usado pelo Docker).

## Desenvolvimento da interface

```bash
npm run build:all   # servidor + interface (dist/ e dist/web)
npm run demo        # servidor com 30 dias de dados FALSOS em http://localhost:3100  (demo / demo-senha-123)
npm run dev:web     # Vite com recarga automática (aponta /api para localhost:3000)
```

## Próximas fases

3. ~~Alertas de falha~~ (feito: webhook), agendamento de relatórios, isolamento de automações em *workers*.
4. As automações: confirmação de consulta e mídia → prontuário (sob demanda).
