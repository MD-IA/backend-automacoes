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
git clone -b claude/kind-thompson-fanlc4 https://github.com/MD-IA/sincronizacao-de-contatos-crm.git
```

Se o código já foi para a branch `main`, remova o `-b claude/kind-thompson-fanlc4`.

```bash
cd sincronizacao-de-contatos-crm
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
curl https://sync.seudominio.com.br/health
```

Deve responder `{"ok":true}`. Se der erro de certificado, espere 1–2 minutos e tente de novo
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

Pronto: entre com esse usuário e senha. Para criar outros usuários, trocar senha ou desativar alguém: `ctl user:add`, `user:passwd`,
`user:disable`, `user:list` (veja `ctl` sem argumentos). Pela própria interface (menu no canto superior direito) você também troca a senha e o tema.

O que tem lá:

- **Painel**: execuções das últimas 24 h e 7 dias, taxa de sucesso, o que está rodando (com progresso ao vivo) e o que precisa de atenção, mais um gráfico dos últimos 30 dias.
- **Execuções**: lista com filtros (automação, status, gatilho, período). Abra uma execução para ver **erros agrupados**,
  linha do tempo, todas as chamadas HTTP, o resultado de **cada paciente** (com exportação em CSV) e a entrada/resultado.
- **Busca nos logs**: digite nome, telefone (com ou sem máscara), CPF ou um pedaço de erro e veja em qual execução apareceu.
- **Automações, Conexões, Webhooks recebidos**: cada automação mostra a **URL do seu webhook** (com botão para copiar e para gerar outro token), as opções, as Conexões ligadas e o agendamento; ligue/desligue sem usar o terminal (as credenciais ficam criptografadas e nunca são mostradas de volta).

Segurança: login obrigatório (5 erros bloqueiam por 15 minutos), sessão que expira em 12 h sem uso, cookie `HttpOnly`/`SameSite=Strict` (e `Secure` em HTTPS) e proteção CSRF.

## Plataforma de automações (banco, conexões, webhooks, logs)

Além do Painel, o serviço agora é uma **plataforma de automações** (veja `ARQUITETURA.md`): guarda cada execução e seus logs
por 30 dias, permite agendar e guardar credenciais criptografadas. Os dados ficam no **volume `app_data`** (`/data`), que sobrevive
a atualizações. O `setup.sh` gera a `APP_SECRET_KEY` (chave que criptografa as credenciais): **copie-a do `.env` para um lugar seguro**.

Além da interface web, você administra tudo por um comando dentro da VPS (na pasta do projeto). Dica: crie um atalho.

```bash
alias ctl='docker compose exec -it sync-contatos node dist/ctl.js'
```

Ver as automações e o que cada uma aceita:

```bash
ctl automations
```

Toda automação já nasce com a **sua configuração e o seu webhook** (nada de criar instância). Para ver a URL do webhook de entrada
(com o token) e o estado de uma automação, no painel (página da automação) ou aqui:

```bash
ctl automation:show --id=sincronizar-pacientes
```

O resultado traz `POST https://<seu-dominio>/hooks/sincronizar-pacientes/<token>`. Quem chamar essa URL dispara a automação com o corpo
do POST (o token é a senha: não compartilhe; `ctl automation:token --id=...` gera outro e o antigo para de funcionar). Aqui entram as credenciais da clínica
no corpo, como o Painel faz; ou deixe as credenciais guardadas nas Conexões, como abaixo.

> **Atualizando de uma versão com instâncias?** As URLs `/hooks/<instância>/<token>` não existem mais: troque nos sistemas que chamavam por `/hooks/<automação>/<token>`.
> O banco é migrado sozinho: a automação que tinha exatamente uma instância mantém configuração, conexões, agendamento e token; as que tinham várias
> começam com o padrão (a tabela `instances` permanece intacta no banco, só como legado).

**Exemplo: sincronizar uma clínica Feegow todo dia às 6h, sem depender do Painel.** Cadastre as credenciais (o valor é pedido sem
aparecer na tela e fica criptografado):

```bash
ctl connection:add --id=feegow-clinica-x --system=feegow --name="Feegow Clínica X" --keys=token
```

```bash
ctl connection:add --id=crm-clinica-x --system=infinitecrm --name="CRM Clínica X" --keys=token
```

Ligue as credenciais à automação e defina o horário (a automação já nasce **ligada**; `automation:disable` pausa webhook e agendamento):

```bash
ctl automation:set --id=sincronizar-pacientes --connect=prontuario=feegow-clinica-x,crm=crm-clinica-x --cron="0 6 * * *"
```

```bash
ctl automation:enable --id=sincronizar-pacientes
```

Testar agora, só com 5 pacientes e sem enviar nada ao CRM:

```bash
ctl run --automation=sincronizar-pacientes --input='{"sample":5,"dry_run":true}'
```

Cada automação tem **um** conjunto de Conexões padrão, usado quando o corpo do webhook não traz as credenciais. Para várias clínicas pelo mesmo webhook, cada chamador envia
`api_token`, `crm_api_token` e `conta_id` da sua clínica no corpo.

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

Backup do banco (contém as credenciais **criptografadas**; guarde junto a `APP_SECRET_KEY`):

```bash
bash deploy/backup.sh
```

**O que acontece quando você atualiza ou reinicia:** o que estava rodando é marcado `interrompido` (aparece em `ctl runs`), webhooks de
entrada recebidos voltam para a fila e são processados, e os agendamentos continuam. Evite atualizar no meio de uma sincronização longa.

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

- **`401` ao chamar o webhook** — faltou ou está errado o header `x-webhook-secret`.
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
