# Auditoria técnica — Plataforma de automações

| | |
|---|---|
| **Data** | 08/12/2026 |
| **Versão auditada** | commit `64875cd` (branch `claude/brave-galileo-8cdmb2`) |
| **Escopo** | 100% do backend (`src/`, ~5 mil linhas), infraestrutura (`Dockerfile`, `docker-compose.yml`, `Caddyfile`, `deploy/`), documentação, testes; interface web (`web/`) com foco em segurança e carga no servidor |
| **Método** | Leitura linha a linha · `tsc` e os 118 testes (todos passam) · `npm audit` · **6 provas de conceito executadas** · benchmark do SQLite com 100 mil itens · teste em navegador real (Playwright) |
| **Provas reproduzíveis** | [`docs/auditoria/`](docs/auditoria) — cada achado marcado com 🧪 foi confirmado executando código, não só lendo |

---

## 0. Status das correções (atualizado após a implementação)

Todos os achados de severidade crítica, alta e média foram corrigidos no código, com testes. Os de baixa severidade também,
exceto três itens deliberadamente adiados (marcados ⏭). Suíte: **138 testes** passando em **Node 22 e Node 24**; imagem Docker
validada rodando com sistema de arquivos só-leitura e sem capacidades.

| ID | Status | O que foi feito |
|---|:-:|---|
| E1 | ✅ | **Sincronização incremental**: cada paciente tem um *fingerprint* (hash do payload) por clínica+CRM; só vai ao CRM o que é novo ou mudou, e o que não é reenviado há 7 dias (revalidação). Os nunca enviados/mais antigos vão **primeiro**, então uma execução interrompida é retomada pela seguinte. Intervalo mínimo **2 s → 0,5 s** com ritmo adaptativo (AIMD): dobra em 429/5xx/erro de rede, volta a acelerar com sucessos. `full=true` força reenvio total. |
| E2 | ✅ | Erros de banco no fim da execução, nos timers do agendador, da fila e da manutenção são capturados; `done` nunca rejeita; `unhandledRejection` só registra; `uncaughtException` desliga com graça e sai com código 1 (o Docker reinicia). |
| E3 | ✅ | Trava e vaga só são liberadas quando o código da automação **realmente** termina (aviso após 30 s); `ctx.sleep` sem vazamento de *listener*. |
| E4 | ✅ | Trava de concorrência **no banco** (`createExclusive` em `BEGIN IMMEDIATE`), com dono (`host:pid:aleatório`) e *heartbeat* a cada 10 s. Servidor e `ctl run` respeitam a mesma trava; execução cujo dono morreu é recolhida em até ~90 s. Cancelar funciona entre processos (`cancel_requested`). `ctl run` trata Ctrl+C. |
| E5 | ✅ | *Fail-fast* em 401/403 do CRM (execução termina como **falhou** com o motivo); *circuit breaker* após 25 falhas seguidas (`CRM_MAX_CONSECUTIVE_FAILURES`); *full jitter* no backoff. |
| E6 | ✅ | Carência de 5 s no desligamento antes de abortar; execução `interrupted` volta para a fila **sem gastar tentativa**; desligando → **503 + `Retry-After`**; `claim` da fila faz um `SELECT` barato antes da transação. |
| E7 | ✅ | CSV em *streaming* (sem limite, respeitando *backpressure*); agrupamento de erros em SQL (`GROUP BY`). |
| S1 | ✅ | **Perfis** `admin`/`operator`/`viewer` aplicados em todas as rotas (viewer vê telefone/CPF/nome mascarados, inclusive no CSV); **auditoria** (`audit_log`, página na interface, `ctl audit`) de login, falhas de login, Conexões, instâncias, disparos, cancelamentos e **exportações de CSV**; **MFA TOTP** (RFC 6238, segredo cifrado, anti-*replay*) via `ctl user:mfa`. ⏭ Índice cego para CPF/telefone adiado (ver abaixo). |
| S2 | ✅ | `TRUSTED_PROXIES`: `X-Forwarded-For`/`-Proto` só valem vindos de proxy confiável, lidos da direita para a esquerda. Limite **por conta** (10 erros em 15 min → 60 s) além de por IP. Exemplo do nginx corrigido. |
| S3 | ✅ | `CRM_ALLOWED_HOSTS`: URL do CRM só https e só hosts permitidos (validado ao salvar a Conexão **e** antes de cada execução). `ping-http` recusa rede interna (resolve o DNS; bloqueia privados, loopback, link-local, CGNAT, IPv6 ULA e mapeados) e não segue redirecionamento. |
| S4 | ✅ | Prévia **sempre mascarada** (`reveal: false`). |
| S5 | ✅ | Nova `SUPABASE_KEY` (aceita chave restrita); aviso no boot se for `service_role`; o Painel pode mandar `empresa` no corpo e dispensar a consulta. |
| S6 | ✅ | `Origin: null` e `Sec-Fetch-Site: cross-site` → 403 (inclusive no login). |
| S7 | ✅ | Formato com `key_id` + AAD (`connection:<id>`); `APP_SECRET_KEY_PREVIOUS` + `ctl key:rotate` (Conexões e segredos de MFA). Formato antigo continua legível. |
| S8 | ✅/⏭ | Token aceito no header `x-webhook-token` (`POST /hooks/<instância>`); token visível só para admin. ⏭ Guardar só o hash do token e HMAC por remetente: adiados (exigem mudar quem envia). |
| S9 | ✅ | HSTS e `Permissions-Policy` no Caddy; cookie `__Host-sid` em HTTPS; scrypt `N=2^15` com re-hash automático no login; `UV_THREADPOOL_SIZE=8`; container `read_only`, `cap_drop: ALL`, `no-new-privileges`, `mem_limit`, `pids_limit`; imagem Node fixada por *digest*; instalador do Docker baixado antes de executar. |
| S10 | ✅ | `react-router-dom` 7.18.7 (`npm audit`: 0 vulnerabilidades); `next` validado com `/^\/(?![\/\\])/`. |
| P1 | ✅ | FTS5 com conteúdo externo (sem cópia do texto) e gatilhos de *delete*; índice sem uso removido (migração 3, reconstrói o índice existente). |
| P2 | ✅ | Limpeza em lotes cedendo o *event loop*; *polling* incremental (`after=`) na interface; busca global pelo `rowid` mais recente com limite inferior por data. |
| P3 | ✅ | `journal_size_limit`, `temp_store`, `cache_size`, `mmap_size`, `PRAGMA optimize` (no boot e a cada 6 h); limite de 50 MB no corpo das respostas HTTP. ⏭ `synchronous=FULL` só para a fila: mantido `NORMAL` (documentado). |
| O1 | ✅ | Litestream opcional (perfil do compose) para bucket S3/B2/R2; `backup.sh` com `integrity_check`, **gpg AES-256** e rotação; roteiro de restauração no `DEPLOY.md`. |
| O2 | ✅ | Alertas por webhook (Slack/Discord/Google Chat/Teams) com deduplicação de 6 h: execução falhou/interrompida/parcial relevante, webhook que esgotou tentativas, instância agendada sem sucesso há 2 períodos, disco < 15%, *event loop* travado > 1 s. `/health/ready` (escrita no banco + idade do *tick* do agendador) usado no `HEALTHCHECK`; ping opcional para monitor externo (`HEALTHCHECK_PING_URL`). |
| O3 | ✅ | GitHub Actions: typecheck + testes em Node 22 e 24, build da web, `npm audit`, build da imagem com teste de fumaça (só-leitura) e publicação no GHCR na branch principal. `DEPLOY.md` com o repositório certo. ⏭ ESLint não adicionado. |
| O4 | ✅ | Imagem em **Node 24 LTS** (fixada por *digest*); CI roda nas duas versões. |
| A1 | ✅/⏭ | `ctx.once(chave, fn)`: efeito executado no máximo uma vez por chave, gravado no banco antes e depois (incerto = não repete por padrão). `ctx.fingerprints(ns)` para automações incrementais. ⏭ Isolamento em *workers* e migração das credenciais do Painel para Conexões: adiados. |

**Adiados de propósito (e por quê):**
- **Isolamento por *worker*** (E3/A1): o problema concreto (trava liberada cedo) foi resolvido sem ele; *workers* trazem custo de
  serialização e de depuração que só se paga com automações que travam a CPU.
- **Índice cego para CPF/telefone** (S1): exigiria trocar a busca da interface (que hoje acha "(11) 90000" por prefixo). Com perfis,
  máscara para *viewer*, auditoria e retenção de 30 dias, o risco residual é baixo.
- **Credenciais do Painel em Conexões**, **hash do token de webhook** e **HMAC**: dependem de mudanças no Painel/remetentes.

## 1. Resumo executivo

A base é **acima da média** para um sistema deste porte: o desenho (plataforma neutra + automações plugáveis + instâncias +
conexões) é limpo, o código é coeso e tipado com rigor (`strict` + `noUncheckedIndexedAccess`), há censura de segredos em
duas camadas, criptografia autenticada das credenciais, sessão/CSRF/CSP bem feitos, fila de entrada durável com
idempotência e 118 testes que passam. Os problemas que encontrei **não são de descuido**; são os que só aparecem quando o
sistema encontra escala, falhas de infraestrutura e o tempo.

**Os 5 riscos que eu resolveria primeiro:**

| # | Risco | Por que importa |
|---|---|---|
| 1 | **Clínicas com mais de ~12 mil pacientes nunca terminam de sincronizar, e os pacientes do fim da lista nunca chegam ao CRM** ([E1](#e1)) | Perda de dados **determinística** e silenciosa para os maiores clientes |
| 2 | **Uma única falha de escrita no banco derruba o processo inteiro** 🧪 ([E2](#e2)) | Disco cheio vira *crash loop*; todas as execuções em andamento são perdidas |
| 3 | **Não há backup automático nem fora da VPS** ([O1](#o1)) | Perder o disco = perder conexões, instâncias, usuários e a memória (`state`) das automações |
| 4 | **Dados de pacientes (dado de saúde, LGPD art. 11) sem trilha de auditoria nem perfis de acesso** ([S1](#s1)) | Qualquer usuário vê, busca e exporta tudo; não há como saber quem acessou o quê |
| 5 | **Timeout e cancelamento não param a execução de verdade** 🧪 ([E3](#e3)) | Hoje é contido pela automação atual; nas próximas (WhatsApp) vira **mensagem duplicada para paciente** |

**Nota por dimensão** (0–10, ponto de vista de produção com dados de saúde):

| Arquitetura | Qualidade de código e testes | Segurança de aplicação | Privacidade / LGPD | Confiabilidade | Performance / escala | Operação |
|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| **8** | **8** | **7** | **4** | **5** | **5** | **3** |

O caminho para 8+ em tudo está no [roteiro](#7-roteiro-priorizado): a maior parte dos itens críticos é de **horas a poucos dias** de trabalho.

---

## 2. O que já está muito bom (e deve ser preservado)

- **Contrato de automação** (`src/platform/automation.ts`): `input`/`config` em zod, conexões por papel, concorrência por
  chave, `ctx.step/item/progress/state`. Separação clara entre *o que* (automação), *para quem/quando* (instância) e *com quais
  credenciais* (conexão).
- **Censura de segredos em duas camadas** (`redact.ts`): por nome de campo **e** por valor conhecido, aplicada a entrada, eventos,
  itens, resumo e URLs.
- **Credenciais** com AES‑256‑GCM (adulteração detectada), senhas com scrypt, token de sessão guardado só como hash,
  comparação em tempo constante, login com tempo constante mesmo para usuário inexistente.
- **Web**: cookie `HttpOnly` + `SameSite=Strict`, CSRF por sessão, CSP restritiva sem `unsafe-eval`, `frame-ancestors 'none'`,
  proteção a *path traversal* nos estáticos, proteção a injeção de fórmula no CSV.
- **Fila de entrada durável**: grava antes de responder, idempotência por índice único parcial, retry com espera crescente, recuperação no boot.
- **Migrações versionadas** por `user_version`, `auto_vacuum=INCREMENTAL` definido antes da 1ª tabela, retenção em lotes.
- **Adapters** de prontuário bem isolados, com proteção contra paginação que "ignora o offset" e contra CPF placeholder (`99999999999`).
- **Documentação** honesta, incluindo as limitações conhecidas.

---

## 3. Matriz de achados

Severidade: 🔴 Crítico · 🟠 Alto · 🟡 Médio · 🔵 Baixo · ⚪ Informativo. 🧪 = confirmado por execução.

| ID | Sev. | Área | Achado |
|---|:-:|---|---|
| [E1](#e1) | 🔴 | Confiabilidade / Performance | Teto de ~12 mil contatos por execução; cauda da lista nunca sincroniza; reenvio total a cada execução |
| [E2](#e2) | 🟠 | Confiabilidade | Erro de banco no fim de uma execução (ou nos timers) derruba o processo 🧪 |
| [E3](#e3) | 🟠 | Confiabilidade | Timeout/cancelamento liberam trava e vaga enquanto o código continua rodando 🧪 |
| [O1](#o1) | 🟠 | Operação | Sem backup automático, sem cópia fora da VPS, sem teste de restauração |
| [O2](#o2) | 🟠 | Operação | Nenhum alerta: falha de sincronização só é vista se alguém abrir a interface |
| [S1](#s1) | 🟠 | Privacidade / LGPD | Dados de saúde em claro em 5 lugares, sem auditoria de acesso, sem perfis, sem MFA |
| [E4](#e4) | 🟡 | Confiabilidade | Trava de concorrência só em memória; execuções sem "dono" (`ctl run`, Ctrl+C, boot) |
| [E5](#e5) | 🟡 | Confiabilidade / Custo | Sem *fail-fast* nem *circuit breaker*: token revogado percorre a base inteira 🧪 |
| [S2](#s2) | 🟡 | Segurança | Bloqueio de login contornável via `X-Forwarded-For` (e *lockout* global atrás de nginx) 🧪 |
| [S3](#s3) | 🟡 | Segurança | "Credenciais nunca são mostradas de volta" é contornável (`baseUrl`) + SSRF no `ping-http` |
| [S4](#s4) | 🟡 | Privacidade | Prévia **sem máscara** devolvida pelo webhook do Painel (`reveal: true` fixo) 🧪 |
| [S5](#s5) | 🟡 | Segurança | Chave *service_role* do Supabase usada só para ler o nome da empresa |
| [P1](#p1) | 🟡 | Performance | FTS duplica todo o texto (26% do banco) + índice não usado 🧪 |
| [P2](#p2) | 🟡 | Performance | Trabalho síncrono pesado no *event loop* (limpeza, `/errors`, *polling* da interface) 🧪 |
| [O3](#o3) | 🟡 | Engenharia | Sem CI/CD; build no servidor de produção; `DEPLOY.md` aponta para outro repositório |
| [O4](#o4) | 🟡 | Plataforma | Node 22 chega ao fim de vida em 30/04/2027; `node:sqlite` ainda experimental nele |
| [A1](#a1) | 🟡 | Arquitetura | Nada no contrato protege efeitos colaterais de execução repetida (*at‑least‑once*) |
| [E6](#e6) | 🔵 | Confiabilidade | Desligamento aborta na hora; deploy consome tentativas da fila; 500 em vez de 503 |
| [E7](#e7) | 🔵 | Correção | CSV truncado silenciosamente em 20 mil linhas |
| [S6](#s6) | 🔵 | Segurança | `Origin: null` gera erro 500 🧪 |
| [S7](#s7) | 🔵 | Criptografia | Cifra das conexões sem AAD e sem versão de chave (rotação impossível) |
| [S8](#s8) | 🔵 | Segurança | Token de webhook na URL e em claro no banco; payload da fila sem censura |
| [S9](#s9) | 🔵 | Hardening | HSTS, `__Host-`, scrypt, *threadpool*, container sem restrições, imagens sem *digest* |
| [P3](#p3) | 🔵 | Performance | Ajustes finos de SQLite e do cliente HTTP (jitter, limite de corpo, WAL) |
| [S10](#s10) | ⚪ | Dependências | `react-router` 6.30.6 com GHSA alto — **testado: não explorável aqui** 🧪 |

---

## 4. Achados detalhados

### 4.1 Confiabilidade e correção

<a id="e1"></a>
#### 🔴 E1 — Clínicas grandes nunca terminam; os pacientes do fim da lista nunca chegam ao CRM

**Onde:** `src/automations/sincronizar-pacientes/index.ts:71` (`timeoutMs: 8 h`), `pipeline.ts:180` (pausa fixa entre contatos),
`.env.example` (`CRM_DELAY_MS=2000`).

**O que acontece.** O envio é serial com 2 s de pausa por contato, mais a latência do CRM. Em 8 h cabem
`28 800 s ÷ (2 s + ~0,3 s) ≈ 12,5 mil` contatos (menos, se houver 429 ou retry). Acima disso:

1. o motor aborta por timeout e a execução termina como `failed`;
2. a próxima execução **recomeça do zero, na mesma ordem** (a ordem vem do prontuário e é estável);
3. resultado: os mesmos ~12 mil primeiros são reenviados todo dia e **quem está depois da posição ~12,5 mil nunca é sincronizado**.

Mesmo abaixo do teto, **toda execução reenvia a base inteira** (o upsert é idempotente, mas o custo não é): uma clínica de
10 mil pacientes ocupa ~6 h por dia de chamadas ao CRM e gera 10 mil linhas de log por dia — numa base estável, quase todas
sem nenhuma mudança real.

**Correção recomendada (nesta ordem):**

1. **Sincronização incremental (delta).** Guarde um *hash* do payload por `sourceId` e envie só o que mudou:
   ```ts
   const h = sha256(JSON.stringify(buildContactPayload(c, opts)));
   if (ctx.state.get(`h:${c.sourceId}`) === h) { unchanged++; continue; }   // nada mudou: não chama o CRM
   await crm.upsert(c, opts, signal);
   ctx.state.set(`h:${c.sourceId}`, h);
   ```
   Para dezenas de milhares de chaves, prefira uma tabela própria (`sync_fingerprints(instance, source_id, hash, updated_at)`)
   com escrita em transação a cada lote. Inclua uma "ressincronização total" manual/semanal para corrigir divergências.
   **Efeito esperado: −95 a −99% de chamadas ao CRM e de escrita no banco a partir da 2ª execução.**
2. **Retomada a partir de checkpoint** (`ctx.checkpoint`, já planejado em ARQUITETURA.md): grave o índice do último contato enviado;
   um timeout/deploy no meio não joga o trabalho fora.
3. **Limitador de taxa adaptativo** no lugar da pausa fixa: *token bucket* por host do CRM, que desacelera com 429/`Retry-After`
   e acelera enquanto o CRM aguenta. Confirme com a InfiniteGear o limite real; 2 s foi herdado do n8n.
4. Timeout proporcional ao trabalho (ou *heartbeat* de progresso) em vez de 8 h fixas.

---

<a id="e2"></a>
#### 🟠 E2 — Um erro de banco derruba o processo inteiro 🧪

**Onde:** `src/platform/engine.ts:233-242` (o `finally` grava o fim da execução) e `engine.ts:123` (`void done.finally(...)`);
`inbox-worker.ts:47-58` e `scheduler.ts:41-49` (callbacks de `setInterval` que acessam o banco); `src/index.ts` (não há
`process.on('unhandledRejection')`).

**O que acontece.** Se `runs.finish()` lançar (disco cheio, `SQLITE_BUSY` além do `busy_timeout`, arquivo corrompido), a promessa
`done` rejeita; o `.finally()` encadeado gera uma rejeição não tratada e o **Node 22 encerra o processo**. O mesmo vale para
exceções dentro dos `tick()` do agendador e da fila.

**Prova** (`docs/auditoria/prova-1-motor.mts`, PoC 2):
```
[2] simulando disco cheio no fim de uma execução…
[2] processo saiu com código 1
Error: SQLITE_FULL: database or disk is full  at Engine.execute (src/platform/engine.ts:236:19)
```

**Impacto.** Com disco cheio o container entra em *crash loop* (`restart: unless-stopped`); a cada boot todas as execuções em
andamento viram `interrompido` e o Painel recebe erro. Uma falha localizada vira indisponibilidade total.

**Correção:** `try/catch` no `finally` do motor (registrar e seguir, com o estado em memória sempre liberado); `try/catch` em
todo callback de timer; `process.on('unhandledRejection' | 'uncaughtException')` com log + desligamento controlado; *health
check* que faz uma escrita mínima no banco ([O2](#o2)); alerta de disco > 80%.

---

<a id="e3"></a>
#### 🟠 E3 — Timeout e cancelamento não param a execução: trava e vaga são liberadas cedo demais 🧪

**Onde:** `src/platform/engine.ts:217-219` (`Promise.race` entre o trabalho e o sinal de abortar) e `engine.ts:238-241` (libera vaga e trava).

**O que acontece.** Quando o timeout ou o cancelamento disparam, o motor **vence a corrida**, marca a execução como terminada,
libera a vaga global e a trava de concorrência — mas a função `run()` da automação **continua executando** em segundo plano
(JavaScript não interrompe uma promessa). A ARQUITETURA.md promete "timeout que vale mesmo se a automação ignora o sinal": o
**registro** termina; o **trabalho**, não.

**Prova** (`prova-1-motor.mts`, PoC 1, `MAX_CONCURRENT_RUNS=1`, automação que não olha `ctx.signal`):
```
[1] run A terminou como "failed" (Tempo limite excedido); efeitos até agora: 1
[1] run B ACEITO com a mesma chave (esperado: ConflictError)
[1] efeitos colaterais após "timeout": 20 (A continuou rodando); execuções simultâneas reais: 2 com MAX_CONCURRENT_RUNS=1
```

**Impacto.** A `sincronizar-pacientes` hoje coopera (confere o sinal a cada contato), então o dano atual é pequeno. Mas o
contrato da plataforma convida a próxima automação (confirmação de consulta por WhatsApp) a cair nisso: duas execuções da mesma
clínica em paralelo = **mensagens duplicadas para pacientes**, e o limite global de concorrência deixa de valer.

**Correção:** manter trava e vaga até a promessa da automação **de fato** terminar (status intermediário `cancelling`, com aviso
se passar de N segundos); a médio prazo, executar cada automação em `worker_threads`/processo filho, que pode ser terminado de
verdade (isso também resolve CPU travando o servidor, citado nas limitações).

---

<a id="e4"></a>
#### 🟡 E4 — Trava de concorrência só em memória; execuções sem "dono"

**Onde:** `engine.ts:70` (`locks` é um `Map` do processo); `src/ctl.ts:221-230` (`ctl run` cria **outro** `Engine` em outro processo);
`stores.ts:537-544` (`markInterrupted` no boot).

**Cenários concretos:**
- `ctl run --instance=X` enquanto o agendador do servidor dispara a mesma instância → **duas sincronizações da mesma clínica**
  (o `ctl` confere o banco antes, mas o servidor não sabe do `ctl`).
- Ctrl+C ou queda do terminal durante `ctl run` (não há tratador de SIGINT) → a execução fica `running` **para sempre**: o botão
  *Cancelar* não faz nada (o servidor não a conhece) e o próprio `ctl run` passa a recusar a instância.
- Reinício do servidor marca como `interrompido` também execuções que estão vivas no processo do `ctl`.

**Correção:** trava no banco (tabela `locks(key PRIMARY KEY, run_id, owner, expires_at)` com renovação, ou índice único parcial
em `runs(concurrency_key) WHERE status IN ('queued','running')`); coluna `heartbeat_at` + identificador do processo em `runs`, e um
"ceifador" que só interrompe execuções cujo *heartbeat* parou; `ctl run` pedir a execução ao servidor via API.

---

<a id="e5"></a>
#### 🟡 E5 — Sem *fail-fast* nem *circuit breaker* 🧪

**Onde:** `pipeline.ts:158-181`; `src/http.ts:113-114`.

**O que acontece.** Com o token do CRM revogado, cada contato recebe 401 e a sincronização **segue até o fim**.

**Prova** (`prova-2-http.mts`, PoC 6): `token do CRM revogado (401): status=partial, chamadas ao CRM=50, itens com falha=50`.
Numa clínica de 10 mil pacientes: ~5,5 h de chamadas inúteis, 10 mil itens de erro, e o resultado aparece como *parcial*, não
como *falha*. Com o CRM fora do ar (5xx), cada contato pode esperar até **126 s** de *backoff* (2+4+…+64 s), sem *jitter* — várias
clínicas em paralelo repetem em sincronia (*thundering herd*).

**Correção:** abortar a execução na 1ª resposta 401/403 do CRM ("token inválido"); *circuit breaker* (ex.: 20 falhas seguidas →
pausa e encerra como `failed` com mensagem clara); *full jitter* no backoff (`random(0, base·2^n)`).

---

<a id="e6"></a>
#### 🔵 E6 — Detalhes do desligamento e da fila

- `engine.shutdown` aborta tudo imediatamente; DEPLOY.md e o `docker-compose.yml` dizem que ele "termina o contato atual".
  Ou ajuste o texto, ou dê alguns segundos de carência antes de abortar.
- Entrada da fila interrompida por deploy (`interrupted`) **conta como tentativa** (`inbox-worker.ts:73,84`): 3 deploys durante
  um processamento e a mensagem é descartada como falha definitiva. Trate `interrupted` com "estorno" (como já é feito para `ConflictError`).
- Chamadas ao webhook durante o desligamento recebem **500** (`engine.ts:81` lança `Error` genérico); o correto é **503 + `Retry-After`**.
- `inbox-worker.ts:32`: um `BEGIN IMMEDIATE` por segundo mesmo com a fila vazia. Barato, mas desnecessário (faça um `SELECT` antes).

<a id="e7"></a>
#### 🔵 E7 — CSV truncado silenciosamente em 20 mil linhas

**Onde:** `src/api.ts:397` e `stores.ts:495` (`Math.min(limit, 20000)`). A interface diz "use o CSV para o restante" quando passa de
2 000 itens, mas acima de 20 000 o CSV também corta, sem avisar. O agrupamento de erros (`api.ts:415`) tem o mesmo teto.
**Correção:** gerar o CSV em *streaming* (`StatementSync.iterate()` + `res.write` em lotes) e agrupar erros em SQL (`GROUP BY`).

---

### 4.2 Segurança e privacidade

<a id="s1"></a>
#### 🟠 S1 — Dados de saúde em claro, sem auditoria de acesso, sem perfis, sem MFA

O fato de alguém ser paciente de uma clínica, com nome, telefone, CPF e nascimento, pode ser enquadrado como **dado pessoal
sensível referente à saúde (LGPD, art. 5º II e art. 11)**. Mostrar os dados completos foi uma decisão consciente do projeto; o
problema está nos controles em volta dela. Hoje esses dados ficam **em claro** em:

1. `run_items` (nome, telefone, CPF) **e** no índice `items_fts`, por 30 dias, repetidos a cada execução;
2. `run_events` com o **corpo da requisição** ao CRM quando ela falha (`http.ts:103`);
3. exportação CSV;
4. `deploy/backup.sh`: arquivo `.db` sem criptografia, na pasta do projeto;
5. `inbox.payload` (webhooks de entrada) sem nenhuma censura.

E faltam os controles que tornam isso defensável:
- **Trilha de auditoria**: não há registro de *quem* buscou um CPF, abriu uma execução, exportou um CSV, viu um token de
  webhook ou alterou uma conexão. Em incidente (ou pedido do titular/ANPD), não há como responder "quem acessou".
- **Perfis de acesso**: todo usuário é administrador total (cria conexões, troca tokens, vê e exporta tudo).
- **MFA**: login só com senha.

**Correção recomendada:**
- Tabela `audit_log(ts, user_id, ip, action, target, details)` gravada em toda mutação e em toda leitura de dado pessoal
  (busca, detalhe de itens, CSV, *reveal*), com retenção maior que a dos logs.
- Perfis `leitura` / `operador` / `admin`; dado pessoal **mascarado por padrão** na interface, com ação "revelar" auditada.
- Busca exata por CPF/telefone com **índice cego** (HMAC‑SHA256 com chave própria): dá para achar `38999566564` sem guardar o número
  em claro no índice de texto.
- Backup criptografado (`age`/`gpg`) e disco da VPS criptografado; TOTP para todos os usuários.
- Documentar o tratamento (RIPD) — o desenho já facilita, porque os dados estão concentrados em poucas tabelas.

<a id="s2"></a>
#### 🟡 S2 — Bloqueio de login contornável via `X-Forwarded-For` 🧪

**Onde:** `src/server-util.ts:46-49` usa o **primeiro** valor de `X-Forwarded-For`, de quem quer que tenha enviado;
`server-util.ts:51` confia em `X-Forwarded-Proto` do mesmo jeito.

**Prova** (`prova-2-http.mts`, PoC 3): `40 senhas erradas, XFF trocando a cada tentativa: 401 (nenhum 429). Mesmo IP sem XFF: …,429`.

**Quando é explorável.** Atrás do Caddy do `docker-compose.yml` o cabeçalho é reescrito pelo proxy (Caddy não confia em XFF de
clientes por padrão), então a instalação padrão está protegida. Mas no caminho alternativo que o próprio `DEPLOY.md` ensina
(nginx com só `proxy_pass`), o nginx **repassa o XFF do cliente**: o atacante escolhe o próprio IP (bloqueio inútil) e, quando não
manda XFF, todo mundo aparece com o IP do gateway do Docker — **20 erros de qualquer um bloqueiam o login de todos** por 15 min.

**Correção:** configuração explícita `TRUST_PROXY` (lista de proxies confiáveis) e uso do primeiro IP **não confiável a partir da
direita**; atualizar o exemplo do nginx com `proxy_set_header X-Forwarded-For $remote_addr; proxy_set_header X-Forwarded-Proto $scheme;`;
adicionar também um limite **por conta** independente de IP (atraso exponencial), para ataques distribuídos.

<a id="s3"></a>
#### 🟡 S3 — A promessa "credenciais nunca são mostradas de volta" é contornável; SSRF no `ping-http`

**Onde:** `src/api.ts:345` permite alterar `config` de uma conexão sem reenviar o segredo; `sincronizar-pacientes/index.ts:91` usa
`config.baseUrl` como destino do token do CRM.

**Cenário:** um usuário da interface muda `baseUrl` da conexão do CRM para um servidor dele e dispara "Executar agora": o token
vai no cabeçalho `authorization` para esse servidor. O mesmo vale para qualquer automação futura que aceite URL por configuração.
O `ping-http` faz GET em qualquer URL (inclusive `127.0.0.1`, rede interna do Docker, endereços privados) e grava até 1 000 caracteres
da resposta quando o status não é o esperado.

**Correção:** lista de hosts permitidos por sistema (ex.: `*.infinitegear.app`); alterar `baseUrl` exige reenviar o segredo;
no `ping-http`, resolver o DNS e recusar IPs privados/loopback/link-local (e não seguir redirecionamento para eles).

<a id="s4"></a>
#### 🟡 S4 — Prévia sem máscara devolvida ao Painel 🧪

**Onde:** `sincronizar-pacientes/index.ts:118` passa `reveal: true` sempre; o próprio `pipeline.ts:43` diz *"uso local/CLI; nunca pelo webhook"*.
**Prova** (`prova-2-http.mts`, PoC 5): `GET /jobs/<id>` devolve `{"name":"Maria Real 0","phoneNumber":"38999566500",…}` completo.
**Correção:** `reveal: ctx.trigger === 'manual'` (ou sempre `false` no `summary`, que também vai para a interface e para o `/jobs`).

<a id="s5"></a>
#### 🟡 S5 — Chave *service_role* do Supabase para ler um nome

**Onde:** `src/integrations/painel-supabase.ts:10`. A *service_role* ignora RLS e dá **controle total** do banco do Painel; aqui ela
serve só para ler `companies.name`, e fica no `.env` de outra VPS. Se esta VPS for comprometida, o Painel inteiro vai junto.
**Correção:** chave *anon* + política RLS que libera só `name`, ou uma função RPC/visão com papel restrito — ou o Painel mandar o
nome da empresa no próprio webhook.

<a id="s6"></a>
#### 🔵 S6 — `Origin: null` gera erro 500 🧪
`src/api.ts:116`: `new URL('null')` lança e vira 500 (`prova-2-http.mts`, PoC 4). Envolver em `try/catch` e responder 403.

<a id="s7"></a>
#### 🔵 S7 — Criptografia das conexões sem AAD e sem versão de chave
`src/platform/crypto.ts`: o *ciphertext* não está amarrado à linha (quem escreve no banco pode trocar o segredo de uma conexão pelo
de outra sem detecção) e não há identificador de chave, então **rotacionar a `APP_SECRET_KEY` é impossível** sem ferramenta própria.
**Correção:** formato `v1 | kid | iv | tag | ct`, AAD = `id` da conexão, e um `ctl key:rotate` que recifra tudo numa transação.
(A derivação por scrypt com sal fixo é aceitável para uma chave aleatória de 256 bits; HKDF seria o mais idiomático.)

<a id="s8"></a>
#### 🔵 S8 — Webhook de entrada
O token vai na URL (`/hooks/<instância>/<token>`): aparece em logs de proxy/APM e no histórico de quem testa com `curl`. Ele também
fica em claro no banco (dá para guardar só o hash, como já é feito com a sessão). O `payload` da fila não passa pela censura de
`secretInputs`. Quando o remetente permitir, prefira assinatura HMAC no cabeçalho.

<a id="s9"></a>
#### 🔵 S9 — Hardening
- **Caddy**: falta `Strict-Transport-Security` (HSTS) e `Permissions-Policy`.
- **Cookie**: use o prefixo `__Host-sid` em HTTPS (impede sobrescrita por subdomínio).
- **scrypt** `N=2^14`: OWASP recomenda `N=2^17` (128 MiB por hash); como isso é pesado para uma VPS pequena, um meio-termo é `2^15` + limite por conta.
- **Threadpool do libuv** (4 threads) é compartilhado entre scrypt do login e DNS do `fetch`: rajadas de login atrasam as
  chamadas aos prontuários. Use `UV_THREADPOOL_SIZE=8+`.
- **Container**: sem `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `read_only: true` (+ `tmpfs`), `mem_limit`,
  `pids_limit`. Uma automação com vazamento de memória pode derrubar a VPS inteira.
- **Imagens** `node:22-alpine` e `caddy:2-alpine` sem *digest* fixo; `deploy/setup.sh` instala o Docker com `curl | sh`.

<a id="s10"></a>
#### ⚪ S10 — `react-router` 6.30.6 com aviso de segurança alto
`npm audit` (web) aponta 4 GHSA. Testei o vetor relevante (redirecionamento aberto pelo `?next=` do login) no Chromium com a interface
compilada: **não é explorável** (`//host` volta para `/`). Achado colateral: `?next=/\algo` deixa o usuário preso na tela de login
após autenticar. Atualize quando migrar para o React Router 7 e valide `next` com `/^\/(?![\/\\])/`.

---

### 4.3 Performance e escala

<a id="p1"></a>
#### 🟡 P1 — O índice de busca duplica todo o texto 🧪

Benchmark com 100 mil itens (`docs/auditoria/prova-3-sqlite.mts`):

| Estrutura | MB | |
|---|--:|---|
| `run_items` | 9,3 | a tabela em si |
| `items_fts_content` | **8,0** | **cópia integral** do texto dentro do FTS (26% do banco) |
| `items_fts_data` | 6,2 | o índice invertido de fato |
| `run_items_ts` / `run_items_run` | 1,7 / 1,6 | usados |
| `run_items_key` | **1,7** | **nenhuma consulta usa** |
| **Total do banco** | **31** | ≈ 310 bytes por item |

Projeção: 20 clínicas × 15 mil pacientes/dia × 30 dias ≈ 9 milhões de itens ≈ **2,8 GB**, só de logs repetidos.

**Correção:** FTS5 com conteúdo externo (`content='run_items', content_rowid='id'` + gatilhos de *delete/update* no formato
`'delete'`) elimina a cópia; remover `run_items_key`; no `events_fts`, indexar só a mensagem e campos escolhidos (hoje o JSON
inteiro de cada chamada HTTP é tokenizado). Somado ao delta de [E1](#e1), o volume cai para menos de 10% do atual.

<a id="p2"></a>
#### 🟡 P2 — Trabalho síncrono pesado no *event loop* 🧪

`node:sqlite` é síncrono: enquanto uma consulta roda, **nenhum webhook, *health check* ou página é atendido**.
- **Limpeza**: apagar 100 mil itens bloqueou o processo por **0,66–0,80 s** no benchmark. Com o volume projetado acima, segundos.
  → Ceder o *event loop* entre os lotes (`await setImmediate()`), rodar de madrugada e fazer `incremental_vacuum` aos poucos.
- **Interface ao vivo**: com uma execução rodando, cada aba aberta pede a cada 2–4 s os **primeiros** 3 000 eventos, 2 000 itens e o
  agrupamento de erros (que lê até 20 mil itens e aplica regex em cada um, `api.ts:402-417`). A API **já aceita** `after=<id>`, mas a
  interface não usa (`web/src/api/queries.ts:49,57`). → *Polling* incremental com `after`, e agrupamento por SQL com cache curto.
- **Busca global** (`stores.ts:504-534`): `ORDER BY e.id DESC` sobre **todas** as ocorrências do termo; para termos comuns cresce
  linearmente com o histórico. → Limitar por `since` padrão (7 dias) ou paginar pelo `rowid`.

<a id="p3"></a>
#### 🔵 P3 — Ajustes finos
- SQLite: `PRAGMA journal_size_limit` (o WAL não encolhe sozinho depois de uma limpeza grande), `PRAGMA optimize` periódico,
  `temp_store=MEMORY`, `mmap_size`, `cache_size`.
- `synchronous=NORMAL` em WAL é a escolha certa para logs, mas **enfraquece** a promessa "gravado antes de responder" da fila de
  entrada em queda de energia/kernel (não em queda do processo). Documente ou use `FULL` só na conexão/escrita da fila.
- Cliente HTTP (`http.ts:95`): `res.text()` sem limite de tamanho (uma resposta gigante estoura a memória); backoff sem *jitter*.

---

### 4.4 Operação e engenharia

<a id="o1"></a>
#### 🟠 O1 — Sem backup automático, fora da VPS, nem teste de restauração

`deploy/backup.sh` é manual e deixa o arquivo na própria VPS. Perder o disco significa perder **conexões, instâncias, usuários e o
`state`** das automações. O `state` é o mais traiçoeiro: nas próximas automações ele guarda "este agendamento já foi avisado";
restaurar um banco vazio ou antigo = **reenviar avisos em massa**.

**Correção:** [Litestream](https://litestream.io) replicando o SQLite continuamente para um bucket S3‑compatível (Cloudflare R2 /
Backblaze B2) com criptografia — RPO de ~1 s, custo de centavos; `APP_SECRET_KEY` guardada num cofre **separado** do backup;
roteiro de restauração escrito e **testado** uma vez por mês.

<a id="o2"></a>
#### 🟠 O2 — Nenhum alerta

Se a sincronização noturna de uma clínica falhar todo dia, ninguém fica sabendo até abrir a interface. O `/health` responde `ok` sem
tocar no banco, no agendador nem na fila, e o Docker não reinicia containers *unhealthy* (só marca).

**Correção (mínimo viável):**
- *Dead man's switch* por instância: alerta se não houver execução `ok` em N horas (ex.: healthchecks.io, ping ao fim de cada execução).
- Alerta imediato em `failed`/`partial`, entrada da fila em `failed`, disco > 80%, *event loop lag* > 500 ms.
- `/health/ready` que faz uma escrita mínima no banco e confere a idade do último `tick` do agendador.
- Monitor de disponibilidade externo no `https://…/health`.
(A fase 3 do roadmap prevê alertas; eu anteciparia para antes das automações de WhatsApp.)

<a id="o3"></a>
#### 🟡 O3 — Sem CI/CD
Não há `.github/workflows`: os 118 testes existem mas nada impede um merge quebrado. O deploy é `git pull` + `docker compose up --build`
**no servidor de produção** (compila com dependências de dev, sem versão de imagem, sem rollback). O `DEPLOY.md` manda clonar
`MD-IA/sincronizacao-de-contatos-crm` na branch `claude/kind-thompson-fanlc4` — outro nome de repositório e outra branch: risco
real de subir código errado.

**Correção:** GitHub Actions com `typecheck` + `test` + build da web + `npm audit --audit-level=high` em todo PR; imagem publicada no
GHCR com a tag do commit; produção faz `docker compose pull` de uma tag específica (rollback = tag anterior). Adicionar ESLint com regras
de promessas do `typescript-eslint` e medição de cobertura de testes.

<a id="o4"></a>
#### 🟡 O4 — Node 22 perto do fim de vida
O Node 22 sai de manutenção em **30/04/2027** (~5 meses). O sistema depende de `node:sqlite`, experimental no 22 (o aviso é escondido
com `--disable-warning=ExperimentalWarning`). Planeje a migração para o **Node 24 LTS**, com a imagem fixada por *digest*, rodando a
suíte de testes nas duas versões no CI durante a transição.

---

### 4.5 Arquitetura

<a id="a1"></a>
#### 🟡 A1 — Efeitos colaterais sem proteção contra repetição

A fila de entrada é, corretamente, *at‑least‑once*. Somada ao retry, a execuções interrompidas por deploy e a [E3](#e3), isso
significa que **uma automação pode rodar duas vezes para o mesmo evento**. Para upsert no CRM não há problema; para "enviar
WhatsApp de confirmação", há. Hoje cada automação teria que resolver isso sozinha.

**Proposta:** uma primitiva na plataforma, gravada no banco antes do efeito:
```ts
await ctx.once(`whatsapp:${agendamento.id}:confirmacao`, () => enviarWhatsApp(...)); // executa no máximo 1 vez por chave
```
implementada sobre uma tabela `effects(owner, key PRIMARY KEY, status, result, at)` — padrão *idempotency key*/*outbox*. Isso torna a
plataforma segura para as automações da fase 4.

**Outras evoluções recomendadas:**
- **Credenciais fora do corpo do webhook do Painel.** Hoje cada chamada traz `api_token` e `crm_api_token`. Migrando para Conexões
  (o Painel manda só `conta_id`), diminui a superfície de vazamento e **permite retomar** uma execução após reinício — hoje
  impossível, porque os tokens só existem em memória.
- **Isolamento por worker** ([E3](#e3)) e **trava/lease no banco** ([E4](#e4)) são os dois passos que deixam a plataforma pronta
  para, no futuro, rodar mais de um processo.

---

## 5. Limites desta auditoria

- Não acessei a VPS de produção, o banco real nem as APIs reais (limites de taxa da InfiniteGear e dos prontuários são desconhecidos).
- O comportamento do Caddy com `X-Forwarded-For` foi avaliado pela documentação dele, não testado em produção.
- Não houve teste de carga com a latência real do CRM; os números de throughput de [E1](#e1) são cálculo a partir da configuração.
- Interface web revisada com foco em segurança e na carga que gera no servidor, não em usabilidade.

## 6. Como reproduzir as provas

Na raiz do repositório, depois de `npm ci`:

```bash
npx tsx docs/auditoria/prova-1-motor.mts
```

```bash
CRM_DELAY_MS=0 npx tsx docs/auditoria/prova-2-http.mts
```

```bash
npx tsx docs/auditoria/prova-3-sqlite.mts
```

A `prova-1` encerra o processo de propósito (é a demonstração de [E2](#e2)).

---

## 7. Roteiro priorizado

**Semana 1 — riscos altos com esforço baixo (cada item < 1 dia)**

| Item | Achados |
|---|---|
| Tratar erros no `finally` do motor e nos timers; `unhandledRejection` com log e saída controlada | E2 |
| Litestream → bucket externo com criptografia; `APP_SECRET_KEY` em cofre separado; 1º teste de restauração | O1 |
| Alertas mínimos: *dead man's switch* por instância, falha/parcial, disco | O2 |
| *Fail-fast* em 401/403 do CRM, *circuit breaker* e *jitter* | E5 |
| `reveal` só no gatilho manual; `Origin: null` → 403; `TRUST_PROXY` + exemplo do nginx corrigido | S4, S6, S2 |
| Trocar a *service_role* do Supabase | S5 |
| HSTS no Caddy; restrições do container (`cap_drop`, `no-new-privileges`, `mem_limit`) | S9 |
| CI no GitHub Actions; corrigir repositório/branch do `DEPLOY.md` | O3 |

**Semanas 2 a 4 — escala e governança**

| Item | Achados |
|---|---|
| Sincronização incremental + checkpoint + limitador de taxa adaptativo | E1 |
| Trava no banco com *lease* + *heartbeat* das execuções; `ctl run` via API | E3, E4 |
| `audit_log`, perfis de acesso, máscara por padrão com "revelar" auditado | S1 |
| FTS com conteúdo externo, remoção do índice sem uso, limpeza que cede o *event loop*, *polling* incremental | P1, P2 |
| CSV em *streaming*; agrupamento de erros em SQL | E7 |

**Trimestre**

| Item | Achados |
|---|---|
| `ctx.once` (efeitos idempotentes) antes das automações de WhatsApp | A1 |
| Execução isolada em *workers* | E3 |
| Credenciais do Painel migradas para Conexões | A1 |
| Node 24 LTS; versão de chave + AAD + `ctl key:rotate`; MFA; índice cego para CPF/telefone | O4, S7, S1 |
