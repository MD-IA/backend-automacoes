#!/usr/bin/env bash
# Instala e sobe tudo numa VPS Ubuntu/Debian limpa (Hostinger, etc.).
# Uso (dentro da pasta do projeto, como root):
#   bash deploy/setup.sh sync.seudominio.com.br     # com HTTPS automático
#   bash deploy/setup.sh                            # sem domínio (só uso interno/teste)
# Pode rodar de novo quantas vezes quiser: não apaga o .env nem troca o segredo.
set -euo pipefail
cd "$(dirname "$0")/.."

DOMAIN="${1:-${DOMAIN:-}}"
say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
warn() { printf '\033[33mAVISO: %s\033[0m\n' "$*"; }
die()  { printf '\n\033[31mERRO: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Rode como root (ou: sudo bash deploy/setup.sh ...)."

say "1/5  Docker"
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true
docker compose version >/dev/null 2>&1 || die "Docker Compose não encontrado. Instale o plugin: apt-get install -y docker-compose-plugin"
echo "Docker OK: $(docker --version)"

say "2/5  Configuração (.env)"
[ -f .env ] || cp .env.example .env
set_env() { # set_env CHAVE valor
  if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}
if ! grep -qE '^WEBHOOK_SECRET=.+' .env; then
  set_env WEBHOOK_SECRET "$(openssl rand -hex 32)"
  echo "Segredo do webhook gerado."
fi
chmod 600 .env
FALTA=""
for k in PAINEL_SUPABASE_URL PAINEL_SUPABASE_SERVICE_KEY VITE_SUPABASE_URL VITE_SUPABASE_PUBLISHABLE_KEY; do
  grep -qE "^$k=.+" .env || FALTA="$FALTA $k"
done
[ -z "$FALTA" ] || die "Preencha no .env ($(pwd)/.env):$FALTA
  (Supabase do Painel de Automações > Project Settings > API: URL, chave service_role e chave publishable/anon)
  Depois rode este script de novo."

say "3/5  HTTPS"
HTTPS=0
if [ -n "$DOMAIN" ]; then
  set_env DOMAIN "$DOMAIN"
  MYIP="$(curl -4fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)"
  DNSIP="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1; exit}' || true)"
  if [ -n "$MYIP" ] && [ "$MYIP" != "$DNSIP" ]; then
    warn "$DOMAIN aponta para '${DNSIP:-nada}', mas esta VPS é $MYIP. Crie/ajuste o registro DNS tipo A. Sem isso o certificado HTTPS não sai."
  fi
  if ss -H -ltn 2>/dev/null | awk '{print $4}' | grep -qE '[:.](80|443)$' \
     && ! docker compose ps --services --status running 2>/dev/null | grep -qx caddy; then
    warn "As portas 80/443 já estão em uso (por outro programa, ex.: nginx/apache). Não vou subir o Caddy."
    warn "O app ficará em 127.0.0.1:3000; aponte o seu proxy atual para ele (veja DEPLOY.md, seção 'Já tenho proxy')."
  else
    HTTPS=1
    set_env COMPOSE_PROFILES https
    if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
      ufw allow 80/tcp >/dev/null && ufw allow 443/tcp >/dev/null && echo "Firewall (ufw): portas 80 e 443 liberadas."
    fi
  fi
else
  warn "Sem domínio: o webhook NÃO ficará acessível pela internet (só em 127.0.0.1:3000). Rode de novo informando o domínio quando tiver."
fi

say "4/5  Subindo os containers (a 1ª vez demora alguns minutos)"
docker compose up -d --build

say "5/5  Conferindo"
OK=0
for _ in $(seq 1 30); do
  if curl -fsS --max-time 3 http://127.0.0.1:3000/health >/dev/null 2>&1; then OK=1; break; fi
  sleep 2
done
[ "$OK" = 1 ] || { docker compose logs --tail=40 sync-contatos || true; die "O serviço não respondeu em /health. Veja os logs acima."; }

SECRET="$(grep '^WEBHOOK_SECRET=' .env | cut -d= -f2-)"
printf '\n\033[32mPRONTO! O serviço está no ar.\033[0m\n\n'
if [ "$HTTPS" = 1 ]; then
  echo "URL base:   https://$DOMAIN   (o certificado pode levar ~1 min na primeira vez)"
  echo "Teste:      curl https://$DOMAIN/health"
fi
echo "Segredo do webhook (header x-webhook-secret): $SECRET"
echo "  -> guarde num lugar seguro; fica também em $(pwd)/.env"
echo "  -> é o mesmo valor do secret HUB_WEBHOOK_SECRET das edge functions do Supabase (DEPLOY.md)"
echo
if [ "$HTTPS" = 1 ]; then echo "Painel: https://$DOMAIN  (entre com o mesmo login do Supabase do painel)"; fi
echo "Depois faça o teste com poucos pacientes (DEPLOY.md)."
