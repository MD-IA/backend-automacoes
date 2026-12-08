#!/usr/bin/env bash
# Backup consistente do banco da plataforma (usa VACUUM INTO: seguro mesmo com o serviço rodando).
# Uso: bash deploy/backup.sh [arquivo-de-saida.db]
set -euo pipefail
cd "$(dirname "$0")/.."
OUT="${1:-backup-$(date +%F-%H%M).db}"
TMP=/data/backup.tmp.db
docker compose exec -T sync-contatos node -e "
const { DatabaseSync } = require('node:sqlite');
try { require('fs').unlinkSync('$TMP'); } catch {}
new DatabaseSync('/data/app.db').exec(\"VACUUM INTO '$TMP'\");
"
docker compose cp "sync-contatos:$TMP" "$OUT"
docker compose exec -T sync-contatos rm -f "$TMP"
chmod 600 "$OUT"
echo "Backup salvo em $OUT"
echo "Ele contém as Conexões CRIPTOGRAFADAS: guarde também a APP_SECRET_KEY do .env (sem ela o backup não abre as credenciais)."
