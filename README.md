# Plataforma de automações

Servidor único que roda **várias automações independentes**. **Toda automação já nasce com o seu webhook de entrada** (`POST /hooks/<automação>/<token>`), além de agendamento opcional, credenciais criptografadas e
**logs pesquisáveis de 30 dias** (SQLite). Veja **[ARQUITETURA.md](ARQUITETURA.md)** para o desenho, o contrato de uma automação
e como criar novas. Você acompanha tudo pela **interface web** (painel, execuções, busca nos logs, conexões, automações e webhooks) e também pela CLI `ctl` — veja [DEPLOY.md](DEPLOY.md).

Automações atuais: `sincronizar-pacientes` (abaixo) e `ping-http` (exemplo mínimo).

## Automação: sincronizar pacientes (prontuários → InfiniteCRM)

Substitui os workflows do n8n (`Exporta Contatos Feegow/Amplimed → InfiniteCRM`, `Sincronização de contatos All4Clinic`).
Busca os pacientes na API do prontuário da clínica e faz **upsert** no InfiniteCRM com a etiqueta **Paciente**.
O Painel continua chamando as **mesmas URLs com o mesmo corpo**; além disso, qualquer serviço pode chamar o **webhook da própria automação**
(`/hooks/sincronizar-pacientes/<token>`, a URL aparece no painel), e ela pode rodar por agendamento usando as Conexões guardadas.

### Webhook de toda automação (sem "instâncias")

Não existe mais o passo de "criar instância": cada automação tem **uma única configuração** (liga/desliga, opções, Conexões padrão,
agendamento opcional) e **uma URL de webhook própria**, criada automaticamente.

```bash
curl -X POST https://<seu-dominio>/hooks/sincronizar-pacientes/<token> -H 'content-type: application/json' \
  -d '{"prontuario_type":"feegow","conta_id":"clinica-x","api_token":"...","crm_api_token":"..."}'
```

- A URL (com o token) está na página da automação no painel, ou no terminal: `ctl automation:show --id=sincronizar-pacientes`. O token é a senha do webhook; `ctl automation:token` gera outro.
- **Credenciais por clínica** vêm no corpo do webhook (como o Painel faz) ou, se faltarem, das **Conexões ligadas à automação**. Várias clínicas = vários chamadores para o mesmo webhook, cada um com o seu corpo.
- Resposta `202` (gravado na fila de entrada antes de responder; falhou → tenta de novo). Automação desligada responde `200` e a entrada fica registrada como ignorada.
- **Mudança de versão:** as URLs antigas `/hooks/<instância>/<token>` deixam de existir. O banco é migrado sozinho: a automação que tinha **exatamente uma** instância herda a configuração e o token; com várias, começa com o padrão (a tabela `instances` continua intacta no banco, só como legado, para você consultar).

```
Painel ──POST──► webhook ──► adapter do prontuário ──► normaliza ──► descarta inválidos ──► deduplica ──► CRM (upsert + tag)
                  (202)       (paginação própria)
```

Cada prontuário é um *adapter* (`src/integrations/prontuarios/`) que sabe **paginar e normalizar** o seu formato. O restante
(deduplicação, retry, pausa entre envios, relatório) é compartilhado em `src/automations/sincronizar-pacientes/pipeline.ts`.
Cada execução grava a linha do tempo, todas as chamadas HTTP e **o resultado de cada paciente** (ok, falha ou descartado), tudo pesquisável.

## Como cada prontuário pagina (o ponto crítico)

| | Feegow | Amplimed | All4Clinic |
|---|---|---|---|
| Endpoint | `GET /v1/api/patient/list` | `GET /pacientes/integration/pattient` | `GET /v1/external/patients` |
| Auth | header `X-Access-Token` | headers `x-authorization` + `identifier: integracao-conex` | header `X-Api-Key` |
| Tipo de paginação | **offset** em registros | **janela de datas** de atualização | **número da página** |
| Tamanho | `limit=5000` | janelas de **89 dias** | `per_page=100` |
| Como avança | 1ª chamada sem offset; depois `offset=5000, 10000…` | 51 janelas para trás: `[hoje-89k, hoje-89(k-1)]` (~12,4 anos) | `page=1, 2, 3…` |
| Quando para | página com **menos de 5000** registros | sempre percorre as 51 janelas | primeira página **vazia** |
| Resposta | `{ content: [...] }` | lista `[...]` | `{ data: [...] }` |
| Falha numa requisição | aborta o job (nada vai ao CRM) | registra a janela e segue (`partial`) | retry com backoff; esgotou → aborta |
| Chave de deduplicação | `patient_id` | CPF (ou nome+telefone) | `id` |

### AsaSaúde — diferente dos demais

A API da AsaSaúde é de **agendamento**: **não existe rota para listar todos os pacientes**. Só se descobre paciente pelos agendamentos.
Usamos `POST /api-proximos-agendamento` (somente leitura), em **janelas de 7 dias** a partir de hoje (17 janelas ≈ 119 dias, configurável), com
`Authorization: <token>` (base64 de `<id da instituição>:<hash>`). Consequências:

- **Só entram pacientes com agendamento** no período, não a base inteira (nem quem só tem histórico).
- A rota **só devolve agendamentos que ainda não tiveram o disparo de confirmação por WhatsApp**; quem já foi disparado não aparece.
- Vem **nome, telefone e CPF** (sem nascimento, sexo ou id do paciente). O CPF só é aceito se for válido: a doc mostra `99999999999`
  em pacientes diferentes, o que juntaria todos num só. Sem CPF válido, a identidade é nome+telefone.
- Sem paginação documentada: o relatório mostra a contagem de cada janela para você ver se alguma parece truncada.
- **Nunca** chamamos `api-agendamento-disparados` (ela marca como disparado e atrapalharia o fluxo de confirmação).

**Descobrir a janela certa com o seu token** (a doc não diz se a rota devolve agendamentos passados). O período é
`ASASAUDE_LOOKBACK_DAYS` (para trás, padrão 0) e `ASASAUDE_LOOKAHEAD_DAYS` (para frente, padrão 119). Teste sem enviar nada:

```bash
# Devolve agendamentos passados? (60 dias para trás, nada para frente). Se todas as janelas vierem 0, a API só olha para frente.
ASASAUDE_LOOKBACK_DAYS=60 ASASAUDE_LOOKAHEAD_DAYS=0 API_TOKEN=<token> npm run sync -- --prontuario=asasaude --dry-run
```

```bash
# Quanto a frente rende? (1 ano). Janela que vier com número redondo (100, 500…) pode estar truncada.
ASASAUDE_LOOKAHEAD_DAYS=365 API_TOKEN=<token> npm run sync -- --prontuario=asasaude --dry-run
```

Na VPS (Docker), acrescente `-e` ao comando do `DEPLOY.md`, por exemplo
`docker compose exec -e API_TOKEN -e ASASAUDE_LOOKBACK_DAYS=60 -e ASASAUDE_LOOKAHEAD_DAYS=0 sync-contatos node dist/cli.js --prontuario=asasaude --dry-run`.
Para fixar o período definitivo, ponha os dois valores no `.env` e rode `docker compose up -d`.
Erros da API vêm como `{"status":"error","msg":"…"}` (ex.: `Não autorizado.` com token errado) e aparecem no relatório.

Campos enviados ao CRM (cada clínica usa as chaves de `metadata` que já usava):

| | `name` | `phoneNumber` | `metadata` |
|---|---|---|---|
| Feegow | `nome` | `celular` só dígitos | `sexo`, `data_nascimento`, `aniversario`, `patient_id` |
| Amplimed | `nomeSocial` formatado (`SILVA, ANA` → `Ana Silva`) | `celular` como vem | `CPF`, `data-de-nascimento`, `aniversario` |
| All4Clinic | `full_name` | `phone` ou `whatsapp`, só dígitos | `sexo`, `data_nascimento`, `aniversario`, `patient_id` |
| AsaSaúde | `paciente` | `telefone1`, só dígitos | `CPF` (só se válido) |

Todos: `tagNames: ["Paciente"]`, `upsert: true`, `upsertTagOperation: INSERTIFNOTEXISTS`.

## Diferenças em relação aos workflows do n8n

Mudanças **intencionais** (todas cobertas por teste):

1. **Sem teto de 50 páginas no All4Clinic** — o workflow perdia silenciosamente pacientes acima de 5000.
2. **Feegow deduplica por `patient_id`**, não por nome+e-mail (que descartava homônimos sem e-mail).
3. **Pacientes sem telefone/nome/id são descartados antes** e contados no relatório. No n8n o Amplimed e o All4Clinic
   mandavam telefone vazio ao CRM (os filtros existiam, mas estavam desconectados).
4. **Data de nascimento sem depender de fuso** (`new Date()` + `toLocaleDateString` podia voltar um dia).
5. **JSON montado por `JSON.stringify`** — o template do n8n quebrava com aspas no nome.
6. **Feegow via `https`** (o workflow usava `http`, mandando o token em texto puro). Se a Feegow recusar, use `FEEGOW_BASE_URL`.
7. **Tokens com `trim()`** (o do Feegow chega com `\t` no começo; o header do n8n tinha um espaço no nome).
8. **Falha de busca nunca vira "sucesso com zero"**: se todas as janelas do Amplimed falham (token ruim) o job falha.
9. **Webhook com segredo** (`x-webhook-secret`); o do n8n era aberto e recebe os tokens no corpo.
10. **Pausa de 2 s também após erro** no CRM (no n8n o ramo de erro pulava a espera).

Mantido igual: pausa de 2 s entre contatos, tudo é buscado **antes** de enviar, o CRM recebe o telefone do mesmo jeito,
`upsertFields`/`getIfExists` de cada prontuário, e o upsert reenvia todo mundo a cada execução (idempotente).

## Rodando

```bash
npm install
cp .env.example .env   # ajuste; o servidor lê variáveis de ambiente (use `node --env-file=.env` ou o seu orquestrador)
npm run dev            # servidor de webhook
npm test               # 118 testes, sem rede
```

**Compatível com o Painel**: o corpo é o mesmo que ele já manda ao n8n. É só trocar a URL.

```bash
curl -X POST http://localhost:3000/webhook/importacao-fgw \
  -H 'x-webhook-secret: <WEBHOOK_SECRET>' -H 'content-type: application/json' \
  -d '{"conta_id":"...","automation_id":"...","api_token":"...","crm_api_token":"...","prontuario_type":"feegow"}'
# 202 {"jobId":"...","status":"running"}   (409 se já houver uma execução dessa clínica)
curl -H 'x-webhook-secret: <WEBHOOK_SECRET>' http://localhost:3000/jobs/<jobId>   # status + relatório
```

Aliases: `/webhook/importacao-fgw`, `/webhook/importacao-amplimed`, `/webhook/importacao-all4clinic`, `/webhook/importacao-asasaude`, ou `POST /sync` com `prontuario_type` (`feegow`, `amplimed`, `all4clinic`, `asasaude`).

### Testar sem sincronizar a clínica inteira

O **modo amostra** (`--sample=N`) busca em páginas pequenas e **para ao juntar N contatos válidos** — não varre a clínica.
Mostra o que o prontuário devolveu, o que foi descartado e **o payload exato** que iria ao CRM (mascarados na CLI; use `--reveal` para ver tudo).

```bash
# 1) Só leitura: busca ~5 pacientes, mostra a prévia e NÃO toca no CRM  (comece por aqui)
API_TOKEN=<token do prontuário> npm run sync -- --prontuario=feegow --sample=5 --dry-run

# 2) Envio real de 5 contatos: confira no CRM se apareceram com a tag "Paciente" e os campos certos
API_TOKEN=... CRM_API_TOKEN=... npm run sync -- --prontuario=feegow --sample=5

# 3) Varredura completa SEM enviar: valida paginação e contagens (Amplimed: as 51 janelas)
API_TOKEN=... npm run sync -- --prontuario=amplimed --dry-run
```

`--reveal` mostra os dados sem máscara (só no seu terminal) · `--json` imprime o relatório completo · logs vão para o stderr.
Os tokens vão por variável de ambiente, nunca por argumento.

**Como ler o resultado**
- `Lotes buscados`: uma linha por página/janela com a quantidade de registros — é aqui que se vê se a paginação anda
  (Feegow `offset=…`, All4Clinic `page=…`, Amplimed `data..data`).
- `Campos do 1º registro`: nomes dos campos que a API devolveu. Se `nome`/`celular` etc. não estiverem lá, o formato mudou.
- `Registros lidos / válidos / duplicados / descartados`: descartados vêm por motivo (`sem_telefone`, `sem_nome`, `sem_id`).
- `⚠`: avisos, por exemplo *"N registros recebidos e nenhum válido"* (com os campos recebidos) — o status vira `PARTIAL`.
- Código de saída `0` = OK; `1` = parcial/abortado.

**Pelo webhook (na VPS, igual ao Painel)** — campos opcionais que o Painel não envia: `sample` (1–100) e `dry_run`.
Com `dry_run` o `crm_api_token` nem é exigido. A prévia vem **sem máscara** em `GET /jobs/<jobId>` → `report.preview` (os logs da plataforma mostram os dados completos, por decisão do projeto).

```bash
curl -X POST https://<seu-dominio>/sync -H 'x-webhook-secret: <segredo>' -H 'content-type: application/json' \
  -d '{"prontuario_type":"feegow","api_token":"...","sample":5,"dry_run":true}'
```

## Atenção operacional

- **Precisa de processo persistente** (VPS/container). Com 2 s por contato, 2.000 pacientes ≈ 67 min e 5.000 ≈ 2,8 h:
  não cabe em função serverless (Vercel/Edge Function) sem reescrever em etapas com estado externo. As execuções ficam gravadas no banco (volume `/data`): se o processo reiniciar, o que estava rodando vira `interrompido` e o Painel pode disparar de novo (o upsert é idempotente). Rode **uma única instância**.
- **Os logs mostram os dados completos dos pacientes** (nome, telefone, CPF), por decisão do projeto, para facilitar achar erros.
  Por isso: a interface exigirá login, o acesso à VPS deve ser restrito e tudo expira em 30 dias. **Tokens e senhas são sempre censurados.**
- Os exports do n8n trazem **tokens e dados reais de pacientes** (`pinData`). Não versione (o `.gitignore` já bloqueia `*.n8n.json`).

## Deploy na VPS

Guia passo a passo para quem só tem acesso ao terminal da VPS: **[DEPLOY.md](DEPLOY.md)**.
Resumo: `git clone …` → `bash deploy/setup.sh sync.seudominio.com.br` (instala Docker, gera o segredo, sobe com HTTPS automático via Caddy).
Atualizar: `git pull && docker compose up -d --build` (o `SIGTERM` deixa o job parar após o contato atual).

## Adicionando um prontuário

1. Crie `src/integrations/prontuarios/<nome>.ts` implementando `Adapter` (`fetchBatches` com a paginação dele, `normalize`, `dedupeKey`, `crmOptions`).
2. Registre em `src/integrations/prontuarios/index.ts` (e em `ProntuarioId` em `src/types.ts`).
3. Escreva os testes de paginação em `test/adapters.test.ts` com respostas sintéticas.
