# Arquitetura: hub de automações + Painel

Dois lados, um só serviço publicado:

- **Painel de Automações** (`painel/`, React + Vite) — onde se cadastram as automações, os prontuários e a configuração de cada
  conta (prontuário, tokens, automações ativas, variáveis). Os dados ficam no **Supabase do painel**. O agendamento também fica
  lá (pg_cron). O painel é servido pelo próprio hub, na mesma origem da API.
- **Hub** (`src/`, Node + SQLite) — **recebe os webhooks e executa**. Guarda cada execução com linha do tempo, chamadas HTTP e
  o resultado de cada item, **pesquisáveis por 30 dias**. Não tem login, usuários, credenciais nem agendador próprios.

```
 Supabase do painel                                    HUB (este repositório)
 ─────────────────────                                 ─────────────────────────────────────────────────────────
 pg_cron (agendamento) ─┐                               POST /webhook/<caminho>   (header x-webhook-secret)
 botão "Executar"  ─────┼─► edge function ──POST──────►   corpo: { conta_id, automation_id, origem }
                        │   (só ids, sem tokens)           │
                        │                                  ▼
 user_configs + Vault ◄─┼──── RPC hub_conta_config ◄── ctx.conta(): prontuário, tokens, variáveis, automações ativas
 (tokens no Vault)      │     (service_role)               │            (lido na hora, nunca gravado no hub)
                        │                                  ▼
 Supabase Auth  ◄───────┴──── /auth/v1/user ◄────────── /api/*  (o painel manda o access_token do login)
                                                           │
 Painel (dist/painel) ◄── servido pelo hub ──────────── Execuções · detalhe · busca nos logs
                                                           │
 Supabase geral: companies ◄── só o nome da empresa nos logs (opcional)
```

## Fluxo de uma execução

1. O cron do Supabase (ou o botão **Executar** do painel) chama a edge function, que faz `POST` no webhook do hub com
   `{ conta_id, automation_id, origem: "agendamento" | "manual" }` e o header `x-webhook-secret`. **Nenhum token vai no corpo.**
2. O hub valida o segredo, descobre a automação pelo caminho, valida a entrada (zod) e responde `202 { jobId, runId }`
   (ou `409` se já há uma execução dessa automação para a mesma conta).
3. A automação chama `ctx.conta(automation_id)`: o hub chama a função `hub_conta_config` do Supabase do painel com a chave
   service_role. Ela devolve prontuário, tokens (lidos do Vault), identifier da Amplimed, automações ativas e variáveis.
   Os tokens entram na lista de censura da execução: nunca aparecem em log, banco ou resposta.
4. Se a automação estiver **desativada para a conta** no painel, a execução termina como `ignorada`.
5. Tudo fica gravado (linha do tempo, HTTP, itens) e aparece no painel em **Execuções** e **Busca**.

`origem` vira o gatilho da execução: `manual` → Manual; `agendamento`/`schedule`/`cron` → Agendamento; sem origem → Webhook.

## Contrato de uma automação

```ts
export default defineAutomation({
  id: 'minha-automacao',            // estável; vira chave no banco
  name: 'Nome que aparece no painel',
  version: '1.0.0',                 // suba ao mudar o comportamento (fica em cada execução)
  input: z.object({ conta_id: z.string(), automation_id: z.string().optional() }),
  secretInputs: ['api_token'],      // campos do corpo que são segredos: removidos e censurados (compatibilidade)
  scopeOf: (input) => input.conta_id,                       // escopo = conta do painel
  concurrency: { key: ({ scope }) => scope ?? '-', onConflict: 'reject' },
  timeoutMs: 3600_000,
  webhooks: [{ path: 'meu-caminho', map: (body) => body }], // POST /webhook/meu-caminho (obrigatório: é por aqui que o painel chama)
  async run(ctx) {
    const conta = await ctx.conta(ctx.input.automation_id); // { prontuario, apiToken, crmToken, variables, activeAutomations… }
    await ctx.step('Buscar dados', async () => {
      const r = await ctx.http.request({ url: '...' });     // CADA chamada fica registrada no log
    });
    ctx.item('id-123', 'ok' | 'failed' | 'skipped', { label: 'Maria', detail: '38999…', error: '…' }); // pesquisável
    ctx.progress(feitos, total);
    ctx.state.set('ultimo', agora);                         // memória por conta que NÃO expira com os logs
    return { status: 'ok' | 'partial' | 'ignored', summary: { enviados: 10 } };
  },
});
```

### O que o hub faz por você
- **Logs automáticos**: linha do tempo (etapas e duração), todas as chamadas HTTP (método, host, status, tempo, tentativas, corpo da
  requisição e da resposta **quando dá erro**), itens e resumo. `ctx.newHttp({ logSuccess: false })` para laços com milhares de chamadas.
- **Censura de segredos**: tokens vindos do painel, campos `secretInputs` e qualquer campo chamado `token`, `authorization`, `senha`,
  `api_key`… somem de entrada, logs, resumo e URLs (`[censurado]`). Os dados de pacientes **aparecem completos** (decisão do projeto).
- **Robustez**: validação antes de rodar, timeout que vale mesmo se a automação ignora o sinal, cancelamento pelo painel,
  concorrência por conta, limite global (`MAX_CONCURRENT_RUNS`), desligamento gracioso e marcação de `interrompido` após reinício.

## Dados

**No hub** (SQLite, `DATA_DIR/app.db`, modo WAL): `runs` · `run_events` (+`events_fts`) · `run_items` (+`items_fts`) · `state`.
A busca ignora acentos e maiúsculas e entende telefone com máscara (`(38) 99956-6564` acha `38999566564`).
**Retenção**: a cada 6 h apaga execuções, eventos e itens com mais de `RETENTION_DAYS` (30). `state` não expira.
As tabelas antigas (`connections`, `instances`, `inbox`, `users`, `sessions`) ficam no arquivo sem uso, para permitir voltar versão.

**No Supabase do painel**: `automations`, `prontuarios`, `user_configs` (tokens movidos para o Vault pelo gatilho
`user_configs_tokens_to_vault`), `user_config_secrets`, `profiles`, `user_roles`. O hub só **lê**, e só pela função `hub_conta_config`.

## Segurança

- Webhooks e `/jobs/*`: header `x-webhook-secret` (comparação em tempo constante). O segredo fica no `.env` do hub e nos secrets das
  edge functions do Supabase.
- `/api/*`: `Authorization: Bearer <access_token do Supabase>`, conferido em `/auth/v1/user` (cache de 60 s). Sem login próprio.
- A chave service_role do painel fica só no `.env` do hub. A função `hub_conta_config` é `SECURITY DEFINER` e só o papel
  `service_role` pode executá-la.
- CORS de `/api` só para `PAINEL_ORIGINS` (o normal é nem precisar: painel e API na mesma origem). CSP restrita ao próprio hub,
  ao Supabase do painel e às fontes do Google.

## API

| Rota | Autenticação | O que faz |
|---|---|---|
| `POST /webhook/<caminho>`, `POST /sync` | `x-webhook-secret` | dispara a automação (202 / 409 / 400) |
| `GET /jobs/<id>` | `x-webhook-secret` | status e relatório de uma execução |
| `GET /health` | — | `{ ok, automacoes, painel }` |
| `GET /api/me`, `/api/overview`, `/api/automations` | login do painel | usuário, resumo, automações do hub e seus webhooks |
| `GET /api/runs` (+ `/:id`, `events`, `items`, `items.csv`, `errors`), `POST /api/runs/:id/cancel` | login do painel | execuções |
| `GET /api/search?q=&in=items\|events` | login do painel | busca nos logs |

O andamento ao vivo é por atualização periódica (2,5 s enquanto a execução roda).

## Limitações conhecidas

- **Uma instância do servidor** (SQLite + trava em memória). Escalar para vários servidores exigiria Postgres.
- Tudo roda **no mesmo processo**: uma automação que trave a CPU atrasa as demais (timeouts e cancelamento mitigam).
- **Deploy no meio de uma execução longa a interrompe** (vira `interrompido`); o próximo disparo do painel roda de novo.
- `node:sqlite` é marcado como experimental no Node 22 (a API usada é pequena e isolada em `src/platform/db.ts`).

## Como criar uma automação nova

1. `src/automations/<id>/index.ts` exportando `defineAutomation` com ao menos um webhook (a pasta é descoberta sozinha).
2. Clientes de sistemas externos reutilizáveis em `src/integrations/` (não dentro da automação).
3. Testes com a rede e o painel simulados (`FakePainel` em `test/helpers.ts`; veja `test/sync-automation.test.ts`).
4. No painel, em **Automações**, cadastre a automação com o webhook `https://<hub>/webhook/<caminho>`.

## Desenvolvimento

```bash
npm run dev          # hub em http://localhost:3000 (precisa do .env com PAINEL_SUPABASE_*)
npm run dev:web      # painel com recarga automática; /api é repassado ao hub local
npm run build:all    # hub (dist/) + painel (dist/painel)
npm test
```
