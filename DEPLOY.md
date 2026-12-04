# Colocando no ar na VPS da Hostinger — passo a passo

Você só precisa saber abrir o terminal da VPS e copiar/colar comandos. Cada bloco abaixo é um comando para colar **inteiro**
e apertar Enter. Se algo der erro, copie a mensagem e me mande.

## O que você precisa antes

1. **O terminal da VPS.** No painel da Hostinger: *VPS → sua VPS → Terminal do navegador* (ou `ssh root@IP-DA-VPS`).
2. **Um subdomínio** só para este serviço, por exemplo `sync.seudominio.com.br`. Ele serve para ter HTTPS
   (o Painel manda tokens no corpo da chamada, então HTTP puro não é seguro).
3. **O IP da VPS** (aparece no painel da Hostinger).
4. **Um token do GitHub** para baixar o código (o repositório é privado):
   GitHub → *Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token*.
   Em *Repository access* escolha só `sincronizacao-de-contatos-crm` e em *Permissions → Contents* marque **Read-only**.
   Copie o token (começa com `github_pat_`); ele só aparece uma vez.

> **O n8n roda nesta mesma VPS?** Se sim, ele já usa as portas 80/443 e o script avisa e não sobe o HTTPS próprio.
> Veja a seção [Já tenho um proxy](#já-tenho-um-proxy-n8n-na-mesma-vps) no fim.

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

Quando pedir **Username**, digite seu usuário do GitHub; em **Password**, cole o **token** (não a senha da conta;
ao colar, nada aparece na tela — é normal). Se o código já foi para a branch `main`, remova o `-b claude/kind-thompson-fanlc4`.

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
uma prévia de 5 pacientes **com dados mascarados** e o JSON exato que seria enviado ao CRM. **Nada é enviado.**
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

No lugar onde o Painel hoje chama o n8n (a função do Supabase que faz o `POST`), troque:

| Prontuário | URL antiga (n8n) | URL nova |
|---|---|---|
| Feegow | `https://n8nwebhook.mdia.com.br/webhook/importacao-fgw` | `https://sync.seudominio.com.br/webhook/importacao-fgw` |
| Amplimed | `.../webhook/importacao-amplimed` | `https://sync.seudominio.com.br/webhook/importacao-amplimed` |
| All4Clinic | `.../webhook/importacao-all4clinic` | `https://sync.seudominio.com.br/webhook/importacao-all4clinic` |

E **adicione um header** em todas as chamadas: `x-webhook-secret: <o segredo do passo 3>`.
O corpo do POST continua exatamente o mesmo. Recomendo trocar **uma clínica por vez** e deixar o n8n ativo até confirmar.

A resposta é `202` com um `jobId` (a sincronização roda em segundo plano). Para acompanhar:

```bash
curl -H "x-webhook-secret: SEU_SEGREDO" https://sync.seudominio.com.br/jobs/ID_DO_JOB
```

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
- **O script avisou que 80/443 estão em uso** — outro serviço (provavelmente o proxy do n8n) já usa essas portas; veja abaixo.
- **`docker: command not found` depois do script** — feche e abra o terminal e rode o script de novo.
- **Quero ver as configurações** — `cat .env` (o arquivo tem o segredo; não compartilhe).

## Já tenho proxy (n8n na mesma VPS)

Se as portas 80/443 já são usadas pelo proxy do n8n (Traefik, Nginx, Caddy…), este serviço não sobe o próprio HTTPS:
ele fica em `127.0.0.1:3000` (só dentro da VPS) e você aponta o proxy existente para ele.

- **Nginx:** em um novo `server { server_name sync.seudominio.com.br; … location / { proxy_pass http://127.0.0.1:3000; } }` com certificado (certbot).
- **Caddy (próprio, fora do compose):** `sync.seudominio.com.br { reverse_proxy 127.0.0.1:3000 }`.
- **Traefik em Docker:** me diga como o n8n está configurado que eu adapto o `docker-compose.yml` com as *labels* certas.

Se for esse seu caso, me avise **como o n8n roda hoje** (rode `docker ps` no terminal da VPS e me mande o resultado) e eu ajusto.
