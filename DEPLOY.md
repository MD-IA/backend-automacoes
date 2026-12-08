# Colocando no ar na VPS da Hostinger — passo a passo

Você só precisa saber abrir o terminal da VPS e copiar/colar comandos. Cada bloco abaixo é um comando para colar **inteiro**
e apertar Enter. Se algo der erro, copie a mensagem e me mande.

## O que você precisa antes

1. **O terminal da VPS.** No painel da Hostinger: *VPS → sua VPS → Terminal do navegador* (ou `ssh root@IP-DA-VPS`).
2. **Um subdomínio** só para este serviço, por exemplo `sync.seudominio.com.br`. Ele serve para ter HTTPS
   (o painel e os logs trafegam dados de pacientes, então HTTP puro não é seguro).
3. **O IP da VPS** (aparece no painel da Hostinger).

> **VPS nova ou sem nada rodando nela?** Então é só seguir os passos. O script só se comporta diferente se já houver
> outro programa (nginx, apache etc.) usando as portas 80/443: nesse caso ele avisa e não sobe o HTTPS próprio.
> Veja [Já tem outro programa nas portas 80/443?](#já-tem-outro-programa-nas-portas-80443) no fim.

## 1) Apontar o subdomínio para a VPS

No lugar onde o DNS do seu domínio é gerenciado, crie um registro:

| Tipo | Nome | Valor |
|---|---|---|
| A | `sync` | o IP da VPS |

Espere uns 5 minutos. Para conferir, no terminal da VPS:

```bash
getent hosts sync.seudominio.com.br
```

Deve mostrar o IP da VPS. (Troque `seudominio.com.br` pelo seu domínio.)

## 2) Baixar o código

```bash
apt-get update && apt-get install -y git
```

```bash
git clone -b claude/compassionate-feynman-9dxcrz https://github.com/MD-IA/backend-automacoes.git
```

Se o código já foi para a branch `main`, remova o `-b claude/compassionate-feynman-9dxcrz`.

```bash
cd backend-automacoes
```

## 3) Rodar a instalação automática

Na primeira vez o script cria o `.env` e para, pedindo os dados do **Supabase do Painel de Automações**
(*Project Settings → API*). Abra o arquivo:

```bash
nano .env
```

e preencha (Ctrl+O, Enter, Ctrl+X para salvar e sair):

| Variável | Onde achar | Pública? |
|---|---|---|
| `PAINEL_SUPABASE_URL` | Project URL | sim |
| `PAINEL_SUPABASE_SERVICE_KEY` | chave `service_role` (secreta) | **não**: só no `.env` |
| `VITE_SUPABASE_URL` | a mesma Project URL | sim |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | chave `anon`/publishable | sim (vai no JavaScript do painel) |

Opcional: `SUPABASE_URL` e `SUPABASE_SERVICE_KEY` do Supabase **geral**, só para mostrar o nome da empresa (tabela `companies`) nos logs.

Depois rode:

```bash
bash deploy/setup.sh sync.seudominio.com.br
```

O script instala o Docker, gera o **segredo do webhook**, monta o painel, sobe o serviço com HTTPS e confere se respondeu.
Na primeira vez demora alguns minutos. No final ele mostra o segredo do webhook: copie e guarde (também fica no `.env`).
Pode rodar de novo quando quiser; ele não troca o segredo.

## 4) Conferir

```bash
curl https://sync.seudominio.com.br/health
```

Deve responder `{"ok":true,...,"painel":true}`. Se vier `"painel":false`, faltou `PAINEL_SUPABASE_URL`/`PAINEL_SUPABASE_SERVICE_KEY` no `.env`. Se der erro de certificado, espere 1–2 minutos e tente de novo
(veja *Problemas comuns* se persistir).

## 5) Testar com poucos pacientes — **sem enviar nada ao CRM**

Os comandos abaixo pedem o token de forma escondida (ele não fica salvo no histórico do terminal).

```bash
read -s -p "Token da API do prontuário: " API_TOKEN; export API_TOKEN; echo
```

Troque `feegow` por `amplimed` ou `all4clinic` conforme a clínica:

```bash
docker compose exec -e API_TOKEN sync-contatos node dist/cli.js --prontuario=feegow --sample=5 --dry-run
```

Vai mostrar: quantas páginas/janelas foram lidas, os campos que a API devolveu, quantos pacientes foram descartados e por quê,
uma prévia de 5 pacientes (mascarados; acrescente `--reveal` para ver completos) e o JSON exato que seria enviado ao CRM. **Nada é enviado.**
Me mande esse resultado (as contagens e os campos, sem dados de pacientes) se algo parecer estranho.

## 6) Testar enviando 5 pacientes de verdade

```bash
read -s -p "Token do InfiniteCRM da clínica: " CRM_API_TOKEN; export CRM_API_TOKEN; echo
```

```bash
docker compose exec -e API_TOKEN -e CRM_API_TOKEN sync-contatos node dist/cli.js --prontuario=feegow --sample=5
```

Abra o CRM e confira se os 5 contatos apareceram com a etiqueta **Paciente** e os campos preenchidos.
Para limpar as variáveis do terminal: `unset API_TOKEN CRM_API_TOKEN`.

## 7) Ligar o Supabase do painel no hub

O hub busca sozinho a configuração de cada conta (prontuário, tokens, automações ativas) no Supabase do painel. Para isso:

1. **Função `hub_conta_config`**: rode no *SQL Editor* do Supabase do painel o arquivo
   `painel/supabase/migrations/` (os dois arquivos, em ordem). O primeiro fecha o acesso público às funções do cofre e
   move para o Vault os tokens que ainda estavam em texto puro; o segundo cria `hub_conta_config`, que só a service_role chama.
   Depois que as edge functions estiverem prontas, `painel/supabase/manual/sincronizacao-no-hub.sql` aponta a sincronização para o hub.
2. **Edge functions** (`execute-webhook` e a do agendamento): elas passam a mandar só os ids, com o segredo no header.
   Em *Edge Functions → Secrets*, crie `HUB_URL` (ex.: `https://sync.seudominio.com.br`) e `HUB_WEBHOOK_SECRET` (o segredo do passo 3).
   O novo `execute-webhook` está em `painel/supabase/functions/execute-webhook/index.ts` (para URLs do n8n continua igual);
   no `check-scheduled-automations` só entra `origem: 'agendamento'` (veja `MUDANCA.md` ao lado). As chamadas ficam assim:

   ```
   POST https://sync.seudominio.com.br/webhook/<caminho>
   x-webhook-secret: <HUB_WEBHOOK_SECRET>
   content-type: application/json

   {"conta_id":"123","automation_id":"<id da automação no painel>","origem":"agendamento"}
   ```

   (`origem` é `"manual"` quando vem do botão Executar.) Tokens **não** vão mais no corpo; se forem, o hub ignora.
3. **No painel → Automações**, o webhook de cada automação passa a ser a URL do hub:

| Prontuário | URL antiga (n8n) | URL nova |
|---|---|---|
| Qualquer um (recomendado) | — | `https://sync.seudominio.com.br/webhook/sincronizar-pacientes` |
| Feegow | `https://<seu-n8n>/webhook/importacao-fgw` | `https://sync.seudominio.com.br/webhook/importacao-fgw` |
| Amplimed | `.../webhook/importacao-amplimed` | `https://sync.seudominio.com.br/webhook/importacao-amplimed` |
| All4Clinic | `.../webhook/importacao-all4clinic` | `https://sync.seudominio.com.br/webhook/importacao-all4clinic` |
| AsaSaúde | — | `https://sync.seudominio.com.br/webhook/importacao-asasaude` |

O caminho `sincronizar-pacientes` descobre o prontuário pela configuração da conta. Os caminhos antigos continuam funcionando
e recusam a execução se o prontuário da conta for outro. Depois disso o n8n não é mais usado e os workflows podem ser desativados
(se preferir, uma clínica por vez).

A resposta é `202` com um `jobId` (roda em segundo plano). Acompanhe pelo painel, em **Execuções**, ou:

```bash
curl -H "x-webhook-secret: SEU_SEGREDO" https://sync.seudominio.com.br/jobs/ID_DO_JOB
```

## O painel (configurar contas, acompanhar execuções, pesquisar logs)

Acesse `https://sync.seudominio.com.br` e entre com o **mesmo login do Supabase do painel** (não há usuário separado no hub).

- **Início**: automações, agendamentos e, do hub, sucessos/falhas das últimas 24 h, o que está rodando e o que precisa de atenção.
- **Automações / Prontuários**: cadastro, como antes.
- **Execuções**: lista com filtros (automação, status, gatilho, conta). Abra uma execução para ver a linha do tempo,
  **erros agrupados**, o resultado de **cada paciente** (com CSV), a entrada e o resultado; e cancelar se ainda estiver rodando.
- **Busca**: digite nome, telefone (com ou sem máscara), CPF ou um pedaço de erro e veja em qual execução apareceu.
- **Tela da conta** (`/automacoes/<conta>`): configuração da conta e, para quem está logado, as últimas execuções dela.

Os dados das execuções ficam 30 dias no volume `app_data` (`/data`), que sobrevive a atualizações. Backup do banco:

```bash
bash deploy/backup.sh
```

**O que acontece quando você atualiza ou reinicia:** o que estava rodando é marcado `interrompido`. O agendamento é do Supabase,
então o próximo horário roda normalmente. Evite atualizar no meio de uma sincronização longa.

## Dia a dia

Ver o que está acontecendo (Ctrl+C para sair):

```bash
docker compose logs -f --tail=100 sync-contatos
```

Ver se está de pé:

```bash
docker compose ps
```

Atualizar para uma versão nova do código:

```bash
git pull
```

```bash
docker compose up -d --build
```

Parar tudo:

```bash
docker compose down
```

O serviço **volta sozinho** se a VPS reiniciar. Se reiniciar no meio de uma sincronização, ela é interrompida;
é só o Painel disparar de novo (o upsert não duplica contatos).

## Problemas comuns

- **`401` ao chamar o webhook** — faltou ou está errado o header `x-webhook-secret` (secret `HUB_WEBHOOK_SECRET` das edge functions).
- **Execução falha com "não tem configuração salva no painel"** — a conta não tem linha em `user_configs`; salve a configuração na tela da conta.
- **Execução falha falando de `hub_conta_config`** — a função do passo 7 não foi criada, ou a chave do `.env` não é a service_role.
- **Execução "ignorada"** — a automação está desativada para aquela conta no painel.
- **Painel diz "Sessão expirada" ou "não está ligado ao Supabase"** — faça login de novo; se persistir, confira `PAINEL_SUPABASE_*` no `.env`.
- **`409`** — já existe uma sincronização dessa clínica rodando; espere terminar (veja `/jobs/<id>`).
- **Certificado HTTPS não sai / navegador reclama** — o DNS ainda não aponta para a VPS (passo 1) ou as portas **80 e 443**
  estão bloqueadas: no painel da Hostinger, *VPS → Segurança → Firewall*, libere TCP 80 e 443. Depois: `docker compose restart caddy`.
- **O script avisou que 80/443 estão em uso** — outro programa da VPS já usa essas portas; veja a última seção.
- **`docker: command not found` depois do script** — feche e abra o terminal e rode o script de novo.
- **Quero ver as configurações** — `cat .env` (o arquivo tem o segredo; não compartilhe).

## Já tem outro programa nas portas 80/443?

Se o script avisou que as portas 80/443 já estão em uso, não sobe o próprio HTTPS: o serviço fica em `127.0.0.1:3000`
(só dentro da VPS) e você aponta o programa que já usa essas portas para ele. Para ver quem está usando:

```bash
ss -ltnp | grep -E ':80 |:443 '
```

- **Nginx:** crie um `server { server_name sync.seudominio.com.br; location / { proxy_pass http://127.0.0.1:3000; } }` e emita o certificado (certbot).
- **Caddy (já instalado):** `sync.seudominio.com.br { reverse_proxy 127.0.0.1:3000 }`.
- **Outro (Traefik, Apache…):** me mande o resultado do comando acima e de `docker ps`, que eu adapto a configuração.

Se a VPS é só para este serviço e algo estranho está nas portas 80/443, me mande o resultado do comando acima.
