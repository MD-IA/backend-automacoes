# Arquitetura — plataforma de automações

Um servidor único (Node + SQLite) que roda **várias automações independentes**. **Toda automação recebe dados por webhook**
(`POST /hooks/<automação>/<token>`, criado sozinho), com agendamento opcional, credenciais criptografadas e **logs pesquisáveis de 30 dias**. A plataforma não conhece nenhuma automação específica:
"Sincronizar pacientes" é só a primeira pasta em `src/automations/`.

```
 Gatilhos                      PLATAFORMA (src/platform)                         Armazenamento
 ───────────                   ──────────────────────────────────────────         ──────────────────
 Painel  POST /webhook/*  ──►  Registro de automações (descobre as pastas)
 Webhook POST /hooks/<id>/<tk> ──►  Fila de entrada DURÁVEL (grava antes de responder) ─► inbox
 Agendador (cron+fuso)    ──►  Motor de execução                                     runs
Interface web / ctl ────►   • valida entrada (zod) e config da automação         run_events (+busca FTS)
                                • concorrência por chave, limite global, timeout     run_items  (+busca FTS)
                                • cancelar, desligar com graça, recuperar no boot    state      (não expira)
                               Contexto (ctx) entregue a cada automação:             connections (AES-256-GCM)
                                 log · step · http · item · progress · state         automation_settings
                                 connection · sleep · redact                         SQLite em /data (volume)
 src/automations/<id>/index.ts  ◄─ plugam aqui:  sincronizar-pacientes · ping-http · (as próximas)
 src/integrations/               clientes de sistemas externos, reutilizados pelas automações (prontuários, InfiniteCRM…)
```

## Dois conceitos

| Conceito | O que é | Onde vive |
|---|---|---|
| **Automação** | Código TypeScript com `defineAutomation({...})`, **mais a sua configuração**: liga/desliga, opções (`config`), Conexões padrão, agendamento opcional e o **token do webhook** | código em `src/automations/<id>/`; configuração no banco (`automation_settings`, criada sozinha) |
| **Conexão** | Credencial criptografada de um sistema externo (Feegow, InfiniteCRM…) | banco (`connections`) |

Não existe "instância": cada automação tem **uma** configuração e **um** webhook. Quem diferencia clínicas é o **corpo do webhook**
(credenciais e `conta_id` por chamada, como o Painel faz; o escopo da execução vem de `scopeOf`). As Conexões ligadas à automação são o
padrão para quando o corpo não traz credenciais.

## Contrato de uma automação

```ts
export default defineAutomation({
  id: 'minha-automacao',            // estável; vira chave no banco
  name: 'Nome para a interface',
  version: '1.0.0',                 // suba ao mudar o comportamento (fica em cada execução)
  input:  z.object({ ... }),        // valida QUALQUER gatilho (e vai gerar o formulário "Executar agora")
  config: z.object({ ... }),        // valida a configuração da automação (editada no painel)
  secretInputs: ['api_token'],      // campos da entrada que são segredos (nunca vão ao banco/logs)
  connections: { crm: { systems: ['infinitecrm'] } },       // credenciais por papel
  scopeOf: (input, config) => input.conta_id,                // escopo da execução (ex.: clínica), tirado da entrada
  concurrency: { key: (i) => i.scope ?? 'x', onConflict: 'reject' | 'queue' },
  timeoutMs: 3600_000,
  triggers: {
    schedule: true,                                           // aceita também cron (configurado no painel)
    inbound: { idempotencyKey: (b) => b.messageId, map: (b) => b }, // OPCIONAL: /hooks/<id>/<token> existe sempre; isto só o personaliza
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
    return { status: 'ok' | 'partial' | 'ignored', summary: { enviados: 10 } };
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
- **Resultado `ignored`**: use quando não havia nada a fazer (ex.: mensagem de quem não é paciente). Fica fora das listas por padrão.

## Gatilhos

| Gatilho | Como | Garantias |
|---|---|---|
| **Painel / avulso** | `POST /webhook/<caminho>` ou `/sync` com `x-webhook-secret` | 202 + `jobId`; 409 se já há execução da mesma chave; `GET /jobs/<id>` |
| **Webhook de entrada** (toda automação) | `POST /hooks/<automação>/<token>` (o token é a senha; aparece no painel e em `ctl automation:show`) | o corpo vira a `input` (passa por `inbound.map`, se houver); grava no banco **antes** de responder 202; repetição (mesma `idempotencyKey`) é ignorada; corpo inválido falha direto, sem retry; falhou → tenta de novo (3×, espera crescente); automação desligada → 200 e fica registrado como ignorado; token errado e automação inexistente dão o mesmo 404 |
| **Agendamento** (opcional) | cron de 5 campos + fuso, na configuração da automação | próximo horário gravado no banco; execuções perdidas com o servidor fora **não** são recuperadas em lote; se a anterior ainda roda, o disparo vira "ignorado" visível |
| **Manual** | `ctl run --automation=…` e o botão "Executar agora" da interface | |

## Dados (SQLite, `DATA_DIR/app.db`, modo WAL)

`connections` · `automation_settings` · `runs` · `run_events` (+`events_fts`) · `run_items` (+`items_fts`) · `inbox` · `state`.
A busca de texto ignora acentos e maiúsculas e entende telefone com máscara (`(38) 99956-6564` acha `38999566564`).
**Retenção**: a cada 6 h apaga `runs`, `run_events`, `run_items` e `inbox` com mais de `RETENTION_DAYS` (30). `state`, `connections` e `automation_settings` **nunca** expiram. Execuções em andamento nunca são apagadas.
Migrações em `src/platform/migrations.ts` (nunca edite uma antiga; acrescente). A migração 3 trocou `instances` por `automation_settings`: migra só
automações que tinham exatamente 1 instância (com várias não dá para saber qual vale), renomeia `inbox.instance_id` → `automation_id` e remapeia
`state.owner` para `<automação>:<escopo>`; a tabela `instances` e a coluna `runs.instance_id` ficam intactas no banco, como legado que ninguém lê.

## Segurança

- Conexões: AES-256-GCM com chave derivada de `APP_SECRET_KEY` (perdeu a chave = perdeu as credenciais; guarde uma cópia).
- Nada de token em texto claro no arquivo do banco, no WAL, nos eventos ou no stdout (testado).
- `/hooks/*` autentica pelo token da automação (404 igual para automação inexistente ou token errado); as demais rotas pelo `WEBHOOK_SECRET`.
- **Interface web** (`web/`, React + Vite + Tailwind, servida pelo mesmo servidor em `dist/web`): login com usuário e senha (scrypt),
  sessão por cookie `HttpOnly` + `SameSite=Strict` (`Secure` em HTTPS), token CSRF em toda mutação, verificação de `Origin`, bloqueio de
  tentativas (5 erros = 15 min), cabeçalhos de segurança (CSP, `X-Frame-Options`…). Os usuários são criados só pelo terminal (`ctl user:add`):
  não há cadastro pela web. A administração por `ctl` continua disponível.

## Limitações conhecidas (v1)

- **Uma instância do servidor** (SQLite + trava em memória). Escalar para vários servidores exigiria Postgres.
- Tudo roda **no mesmo processo**: uma automação que trave a CPU atrasa as demais (timeouts e cancelamento mitigam). Isolar por
  processo é possível depois sem mudar o contrato.
- **Deploy no meio de uma execução longa a interrompe** (vira `interrompido`; entradas de webhook voltam para a fila). Retomada a
  partir de um ponto (`ctx.checkpoint`) está planejada.
- `node:sqlite` é marcado como experimental no Node 22 (a API usada é pequena e isolada em `src/platform/db.ts`).

## Como criar uma automação nova

1. `src/automations/<id>/index.ts` com `defineAutomation` (use `ping-http` como modelo mínimo).
2. Clientes de sistemas externos reutilizáveis em `src/integrations/` (não dentro da automação).
3. Testes com a rede simulada (veja `test/sync-automation.test.ts` e `test/platform-engine.test.ts`).
4. `docker compose up -d --build`. Pronto: a automação já aparece no painel com o seu webhook; ligue as Conexões e o agendamento (se quiser) na página dela ou com `ctl automation:set …` (ver `DEPLOY.md`).

## API da interface (`/api`, cookie de sessão)

`/api/login|logout|me|status` · `/api/overview` · `/api/automations` (com JSON Schema de entrada e config, usado para gerar formulários) ·
`/api/automations/:id` (GET configuração + `webhookPath`; PATCH `config`, `connections`, `scheduleCron`, `scheduleTz`, `enabled`; + `enable`, `disable`, `rotate-token`, `run`) · `/api/connections` (nunca devolve segredos) ·
`/api/runs` (filtros + paginação) · `/api/runs/:id` (`events`, `items`, `items.csv`, `errors` agrupados, `cancel`) · `/api/search` · `/api/inbox` (filtro `automation`).
O andamento ao vivo é por atualização periódica (2 s enquanto a execução roda); não há SSE.

## Desenvolvimento da interface

```bash
npm run build:all   # servidor + interface (dist/ e dist/web)
npm run demo        # servidor com 30 dias de dados FALSOS em http://localhost:3100  (demo / demo-senha-123)
npm run dev:web     # Vite com recarga automática (aponta /api para localhost:3000)
```

## Próximas fases

3. Alertas de falha (e-mail/WhatsApp), retomada após reinício (`ctx.checkpoint`) e agendamento de relatórios.
4. As automações: confirmação de consulta e mídia → prontuário (sob demanda).
