# Colocando no ar na VPS da Hostinger — passo a passo

Você só precisa saber abrir o terminal da VPS e copiar/colar comandos. Cada bloco abaixo é um comando para colar **inteiro**
e apertar Enter. Se algo der erro, copie a mensagem e me mande.

## O que você precisa antes

1. **O terminal da VPS.** No painel da Hostinger: *VPS → sua VPS → Terminal do navegador* (ou `ssh root@IP-DA-VPS`).
2. **Um subdomínio** só para este serviço, por exemplo `sync.seudominio.com.br`. Ele serve para ter HTTPS
   (o Painel manda tokens no corpo da chamada, então HTTP puro não é seguro).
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
git clone -b claude/brave-galileo-8cdmb2 https://github.com/MD-IA/backend-automacoes.git
```

Se o código já foi para a branch `main`, remova o `-b claude/brave-galileo-8cdmb2`.

```bash
cd backend-automacoes
```

## 3) Rodar a instalação automática

```bash
bash deploy/setup.sh sync.seudominio.com.br
```

O script instala o Docker, cria o arquivo de configuração com um **segredo gerado automaticamente**, sobe o serviço
com HTTPS e confere se respondeu. Na primeira vez demora alguns minutos. No final ele mostra o
**segredo do webhook** — copie e guarde (também fica no arquivo `.env`). Pode rodar de novo quando quiser; ele não troca o segredo.

## 4) Conferir

```bash
curl https://sync.seudominio.com.br/health/ready
```

Deve responder `{"ok":true,"db":true,...}` (o banco aceita escrita e o agendador está girando). Se der erro de certificado, espere 1–2 minutos e tente de novo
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

## 7) Ligar o Painel no serviço novo

Este serviço substitui os workflows do n8n. A única mudança necessária é no Painel: onde ele hoje chama o n8n (a função do Supabase que faz o `POST`), troque:

| Prontuário | URL antiga (n8n) | URL nova |
|---|---|---|
| Feegow | `https://<seu-n8n>/webhook/importacao-fgw` | `https://sync.seudominio.com.br/webhook/importacao-fgw` |
| Amplimed | `.../webhook/importacao-amplimed` | `https://sync.seudominio.com.br/webhook/importacao-amplimed` |
| All4Clinic | `.../webhook/importacao-all4clinic` | `https://sync.seudominio.com.br/webhook/importacao-all4clinic` |
| AsaSaúde | — (novo, não existia no n8n) | `https://sync.seudominio.com.br/webhook/importacao-asasaude` (com `prontuario_type: "asasaude"`) |

E **adicione um header** em todas as chamadas: `x-webhook-secret: <o segredo do passo 3>`.
O corpo do POST continua exatamente o mesmo. Depois que o Painel apontar para a URL nova, **o n8n não é mais usado por este fluxo** e os três workflows podem ser desativados.
Se preferir ir com cautela, troque **uma clínica por vez** e desative cada workflow antigo só depois de conferir no CRM (opcional).

A resposta é `202` com um `jobId` (a sincronização roda em segundo plano). Para acompanhar:

```bash
curl -H "x-webhook-secret: SEU_SEGREDO" https://sync.seudominio.com.br/jobs/ID_DO_JOB
```

## Interface web (acompanhar execuções e pesquisar logs)

Depois do `setup.sh`, acesse `https://sync.seudominio.com.br` no navegador. Na primeira vez não existe nenhum usuário: crie o seu
no terminal da VPS (a senha é pedida sem aparecer na tela; mínimo 10 caracteres):

```bash
docker compose exec -it sync-contatos node dist/ctl.js user:add --username=seu-usuario
```

Pronto: entre com esse usuário e senha. **Ligue o código de verificação (MFA)** do seu usuário: o comando mostra uma chave para
cadastrar no Google Authenticator, Authy, 1Password etc.; daí em diante o login pede também o código de 6 dígitos.

```bash
docker compose exec -it sync-contatos node dist/ctl.js user:mfa --username=seu-usuario --on
```

**Perfis de acesso** (escolha o menor que resolve):

| Perfil | Pode |
|---|---|
| `admin` | tudo: Conexões (credenciais), instâncias, token de webhook, página de Auditoria |
| `operator` | executar agora, cancelar, ligar/desligar instâncias; vê tudo, mas não mexe em credenciais nem configurações |
| `viewer` | só olhar; telefone, CPF e nome dos pacientes aparecem **mascarados** (também no CSV) |

```bash
docker compose exec -it sync-contatos node dist/ctl.js user:add --username=fulano --role=viewer
```

Outros comandos: `user:role --username=X --role=operator`, `user:passwd`, `user:disable`, `user:list` (mostra perfil e se tem MFA).
Pela interface (menu no canto superior direito) cada um troca a própria senha e o tema.

O que tem lá:

- **Painel**: execuções das últimas 24 h e 7 dias, taxa de sucesso, o que está rodando (com progresso ao vivo) e o que precisa de atenção, mais um gráfico dos últimos 30 dias.
- **Execuções**: lista com filtros (automação, instância, status, gatilho, período). Abra uma execução para ver **erros agrupados**,
  linha do tempo, todas as chamadas HTTP, o resultado de **cada paciente** (com exportação em CSV) e a entrada/resultado.
- **Busca nos logs**: digite nome, telefone (com ou sem máscara), CPF ou um pedaço de erro e veja em qual execução apareceu.
- **Automações, Instâncias, Conexões, Webhooks recebidos**: cadastre e ligue/desligue tudo sem usar o terminal (as credenciais ficam criptografadas e nunca são mostradas de volta).
- **Auditoria** (só admin): quem entrou, quem errou a senha, quem alterou Conexões/instâncias, quem disparou/cancelou e **quem exportou CSV com dados de pacientes**. Também no terminal: `ctl audit`.

Segurança: login obrigatório com MFA opcional (5 erros do mesmo IP bloqueiam por 15 min; 10 erros na mesma conta, de qualquer IP,
bloqueiam por 1 min), sessão que expira em 12 h sem uso, cookie `__Host-sid` `HttpOnly`/`SameSite=Strict`/`Secure` em HTTPS,
proteção CSRF e pedidos vindos de outros sites recusados.

## Plataforma de automações (banco, conexões, instâncias, logs)

Além do Painel, o serviço agora é uma **plataforma de automações** (veja `ARQUITETURA.md`): guarda cada execução e seus logs
por 30 dias, permite agendar e guardar credenciais criptografadas. Os dados ficam no **volume `app_data`** (`/data`), que sobrevive
a atualizações. O `setup.sh` gera a `APP_SECRET_KEY` (chave que criptografa as credenciais): **copie-a do `.env` para um lugar seguro**.

Tudo também pode ser administrado por um comando dentro da VPS (na pasta do projeto). Dica: crie um atalho.

```bash
alias ctl='docker compose exec -it sync-contatos node dist/ctl.js'
```

Ver as automações e o que cada uma aceita:

```bash
ctl automations
```

**Exemplo: sincronizar uma clínica Feegow todo dia às 6h, sem depender do Painel.** Cadastre as credenciais (o valor é pedido sem
aparecer na tela e fica criptografado):

```bash
ctl connection:add --id=feegow-clinica-x --system=feegow --name="Feegow Clínica X" --keys=token
```

```bash
ctl connection:add --id=crm-clinica-x --system=infinitecrm --name="CRM Clínica X" --keys=token
```

Crie a instância (automação + clínica + credenciais + horário) e ligue:

```bash
ctl instance:add --id=sync-clinica-x --automation=sincronizar-pacientes --name="Clínica X" --scope=clinica-x --connect=prontuario=feegow-clinica-x,crm=crm-clinica-x --cron="0 6 * * *"
```

```bash
ctl instance:enable --id=sync-clinica-x
```

Testar agora, só com 5 pacientes e sem enviar nada ao CRM:

```bash
ctl run --instance=sync-clinica-x --input='{"sample":5,"dry_run":true}'
```

**Investigar erros** (guardado por 30 dias):

```bash
ctl runs --status=failed
```

```bash
ctl run:show --id=ID_DA_EXECUCAO --events
```

```bash
ctl run:show --id=ID_DA_EXECUCAO --items=failed
```

Buscar um paciente (nome, telefone ou CPF) em todas as execuções, ou um texto de erro:

```bash
ctl logs:search "João da Silva" --items
```

```bash
ctl logs:search "telefone inválido"
```

**O que acontece quando você atualiza ou reinicia:** novas chamadas recebem `503` com `Retry-After` por alguns segundos; o que estava
rodando tem 5 s para terminar e depois é marcado `interrompido`. Webhooks de entrada voltam para a fila **sem gastar tentativa**, e os
agendamentos continuam. Uma sincronização interrompida **não recomeça do zero**: a próxima execução envia primeiro quem ainda não foi.

## Como a sincronização envia ao CRM (e por que ficou mais rápida)

- **Só o que mudou**: para cada clínica + CRM o servidor guarda um *fingerprint* (hash) do que já enviou de cada paciente. Na execução
  seguinte, só vai ao CRM quem é **novo** ou **teve algum dado alterado**. O resumo da execução mostra `pending` (a enviar) e
  `unchanged` (iguais ao último envio). Para garantir que o CRM não divirja, quem não é reenviado há **7 dias** é reenviado.
- **Ritmo adaptativo**: o intervalo mínimo entre envios é `CRM_DELAY_MS` (padrão **500 ms**, antes era 2 s fixo). Se o CRM responder
  429 ou 5xx, o intervalo dobra (até 30 s) e volta a diminuir com os sucessos.
- **Para cedo quando não adianta continuar**: token do CRM recusado (401/403) encerra a execução na hora como **falhou**, com o motivo;
  25 falhas seguidas (CRM fora do ar) também interrompem (`CRM_MAX_CONSECUTIVE_FAILURES`).
- **Forçar reenvio total**: execute com `{"full": true}` na entrada (interface, `ctl run --input='{"full":true}'` ou no corpo do webhook).
- **URL do CRM nas Conexões**: só `https` e só hosts em `CRM_ALLOWED_HOSTS` (padrão: o host de `CRM_BASE_URL`). Isso impede que alguém
  troque a URL da Conexão e receba o token do CRM. Se vocês usam outro domínio do CRM, liste-o, ex.:
  `CRM_ALLOWED_HOSTS=api.crm.infinitegear.app,*.infinitegear.app`.

## Alertas e monitoramento

Defina no `.env` e rode `docker compose up -d`:

- `ALERT_WEBHOOK_URL`: URL de *incoming webhook* do Slack, Discord, Google Chat ou Teams. Avisa quando: uma execução **falha** ou é
  **interrompida**; termina **parcial** com 5%+ de falhas (ou nenhum sucesso); um webhook recebido **esgota as tentativas**; uma instância
  agendada fica **2 períodos sem nenhuma execução bem-sucedida**; o disco fica com **menos de 15% livre**; o servidor fica **travado
  mais de 1 s**. O mesmo alerta não se repete por 6 h.
- `PUBLIC_URL=https://sync.seudominio.com.br`: os alertas trazem link direto para a execução.
- `HEALTHCHECK_PING_URL`: URL de um monitor externo (ex.: healthchecks.io, Uptime Kuma "push"). O servidor chama a cada minuto
  enquanto está saudável; se parar de chamar (VPS caiu, container travado), **o monitor avisa você**. Recomendado.

O container tem `HEALTHCHECK` em `/health/ready` (`docker compose ps` mostra `healthy`).

## Backups

### Backup diário criptografado (recomendado para todos)

```bash
apt-get install -y gnupg
```

```bash
bash deploy/backup.sh
```

Na primeira vez ele gera a senha dos backups em `deploy/.backup-pass`. **Copie essa senha para o seu gerenciador de senhas** (junto com
a `APP_SECRET_KEY` do `.env`): sem ela os backups não abrem. Os arquivos ficam em `backups/` (`.db.gpg`, AES-256), os 14 mais recentes.
Para agendar todo dia às 3h (troque o caminho pela pasta do projeto):

```bash
echo '0 3 * * * root cd /root/backend-automacoes && bash deploy/backup.sh >/var/log/backup-automacoes.log 2>&1' > /etc/cron.d/backup-automacoes
```

Um backup que fica só na VPS não protege contra perder a VPS: copie a pasta `backups/` para fora (ex.: `rclone` para Google Drive/B2,
ou `scp` para outra máquina), ou use o backup contínuo abaixo.

### Backup contínuo para um bucket (Litestream)

Replica o banco a cada ~10 s para um bucket S3-compatível (Backblaze B2, Cloudflare R2, AWS S3), guardando 7 dias de pontos de
restauração. Crie o bucket e uma chave com acesso só a ele, e no `.env`:

```
LITESTREAM_REPLICA_URL=s3://nome-do-bucket/automacoes
LITESTREAM_ENDPOINT=https://s3.us-west-004.backblazeb2.com
LITESTREAM_ACCESS_KEY_ID=...
LITESTREAM_SECRET_ACCESS_KEY=...
COMPOSE_PROFILES=https,litestream
```

(`LITESTREAM_ENDPOINT` vazio para AWS; para R2 é `https://<conta>.r2.cloudflarestorage.com`. Se não usa o Caddy, `COMPOSE_PROFILES=litestream`.)

```bash
docker compose up -d
```

```bash
docker compose logs --tail=20 litestream
```

### Restaurar

1. Pare o serviço (e o Litestream, se usar): `docker compose stop sync-contatos litestream`
2. Obtenha o arquivo do banco:
   - **de um backup diário**: `gpg -d backups/automacoes-AAAA-MM-DD-HHMM.db.gpg > /tmp/app.db` (pede a senha de `deploy/.backup-pass`)
     e coloque-o no volume, guardando o atual:

```bash
docker compose run --rm --no-deps -v /tmp:/restore --entrypoint sh sync-contatos -c 'cp /data/app.db /data/app.db.antes-da-restauracao; cp /restore/app.db /data/app.db; rm -f /data/app.db-wal /data/app.db-shm'
```

   - **do Litestream** (última versão replicada; para um momento específico acrescente `-timestamp 2026-12-01T03:00:00Z`):

```bash
docker compose run --rm litestream restore -o /data/restore.db /data/app.db
```

```bash
docker compose run --rm --no-deps --entrypoint sh sync-contatos -c 'cp /data/app.db /data/app.db.antes-da-restauracao; mv /data/restore.db /data/app.db; rm -f /data/app.db-wal /data/app.db-shm'
```

3. Suba de novo: `docker compose up -d` e confira `curl http://127.0.0.1:3000/health/ready`.

A `APP_SECRET_KEY` precisa ser a mesma da época do backup (as Conexões estão cifradas com ela). **Teste a restauração uma vez** numa
máquina de teste: backup que nunca foi restaurado não é backup.

## Trocar a chave mestra (APP_SECRET_KEY)

Se a chave vazou, ou como rotina anual:

1. No `.env`: `APP_SECRET_KEY_PREVIOUS=<a chave atual>` e `APP_SECRET_KEY=<nova, gerada com: openssl rand -hex 32>`
2. `docker compose up -d`
3. Re-cifrar tudo com a nova:

```bash
docker compose exec sync-contatos node dist/ctl.js key:rotate
```

4. Apague `APP_SECRET_KEY_PREVIOUS` do `.env` e `docker compose up -d`. Guarde a nova chave no gerenciador de senhas.

## Webhook de entrada (sistemas externos chamando uma instância)

Prefira mandar o token no header, não na URL (URLs aparecem em logs de proxies):

```
POST https://sync.seudominio.com.br/hooks/<instância>
x-webhook-token: <token da instância>
```

O formato antigo `POST /hooks/<instância>/<token>` continua aceito para remetentes que não permitem header. O token aparece na
página da instância (só para admin) e em `ctl instance:show`.

## Quem já tinha instalado: o que mudou nesta versão

Rodar `bash deploy/setup.sh sync.seudominio.com.br` de novo aplica tudo (não troca segredos). Confira:

- `CRM_DELAY_MS=2000` no `.env` vira `500` automaticamente (o ritmo agora se ajusta sozinho).
- `SUPABASE_SERVICE_KEY` continua funcionando, mas o servidor avisa no log se for uma chave *service_role* (acesso total ao banco do
  Painel). Troque por `SUPABASE_KEY=<chave que só lê a tabela companies>`; ou o Painel pode mandar `"empresa": "Nome"` no corpo.
- Se alguma Conexão do CRM usa uma URL diferente de `CRM_BASE_URL`, liste o host em `CRM_ALLOWED_HOSTS`, senão a execução falha com
  "Host do CRM não permitido".
- Se o serviço está atrás de um nginx em **outra máquina** (não no mesmo host), coloque o IP dele em `TRUSTED_PROXIES`.
- Na primeira subida, o banco é migrado (índice de busca reconstruído): pode levar alguns segundos a mais.
- A primeira sincronização de cada clínica depois da atualização ainda envia todos (ainda não há memória); as seguintes só o que mudou.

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

O serviço **volta sozinho** se a VPS reiniciar (e o Docker reinicia o container se ele travar). Se reiniciar no meio de uma
sincronização, ela é interrompida; a próxima (agendada ou disparada pelo Painel) continua de onde parou, e o upsert não duplica contatos.

## Problemas comuns

- **`401` ao chamar o webhook** — faltou ou está errado o header `x-webhook-secret`.
- **`409`** — já existe uma sincronização dessa clínica rodando; espere terminar (veja `/jobs/<id>`).
- **`503` com `Retry-After`** — o serviço está reiniciando (atualização); tente de novo em alguns segundos.
- **Execução "falhou: O CRM recusou o token (HTTP 401)"** — o token do CRM da clínica foi trocado ou revogado; atualize a Conexão (ou o Painel).
- **"Host do CRM não permitido"** — a URL do CRM na Conexão não está em `CRM_ALLOWED_HOSTS`.
- **Login pede código e o código não funciona** — confira se o relógio do celular está no automático. Em último caso, um admin desliga o
  MFA no terminal: `ctl user:mfa --username=X --off`.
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

- **Nginx:** crie o site abaixo e emita o certificado (certbot). Os dois `proxy_set_header` são importantes: o primeiro **substitui**
  o `X-Forwarded-For` que o cliente mandar pelo IP real (senão alguém escolhe o próprio IP e escapa do limite de tentativas de login);
  o segundo avisa o app que a conexão é HTTPS (cookie `Secure`).

  ```
  server {
    server_name sync.seudominio.com.br;
    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
    location / {
      proxy_pass http://127.0.0.1:3000;
      proxy_set_header Host $host;
      proxy_set_header X-Forwarded-For $remote_addr;
      proxy_set_header X-Forwarded-Proto $scheme;
    }
  }
  ```
- **Caddy (já instalado):** `sync.seudominio.com.br { reverse_proxy 127.0.0.1:3000 }`.
- **Outro (Traefik, Apache…):** me mande o resultado do comando acima e de `docker ps`, que eu adapto a configuração.

Se a VPS é só para este serviço e algo estranho está nas portas 80/443, me mande o resultado do comando acima.
