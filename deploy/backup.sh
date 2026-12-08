#!/usr/bin/env bash
# Backup consistente do banco da plataforma (VACUUM INTO: seguro mesmo com o serviço rodando),
# CRIPTOGRAFADO com gpg (AES-256) e com rotação dos antigos.
#
# Uso:  bash deploy/backup.sh                  -> backups/automacoes-AAAA-MM-DD-HHMM.db.gpg
#       BACKUP_KEEP=30 bash deploy/backup.sh   -> mantém os 30 mais recentes (padrão 14)
# Senha: arquivo deploy/.backup-pass (chmod 600; criado na 1ª vez) ou variável BACKUP_PASSPHRASE.
# Sem gpg instalado:  apt-get install -y gnupg
# Agendar (todo dia 3h):  echo '0 3 * * * root cd /caminho/do/projeto && bash deploy/backup.sh >/var/log/backup-automacoes.log 2>&1' > /etc/cron.d/backup-automacoes
# Restaurar: veja DEPLOY.md, "Restaurar um backup".
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077

DIR="${BACKUP_DIR:-backups}"
KEEP="${BACKUP_KEEP:-14}"
PASSFILE="${BACKUP_PASSFILE:-deploy/.backup-pass}"
STAMP="$(date +%F-%H%M)"
TMP=/data/backup.tmp.db
mkdir -p "$DIR"

command -v gpg >/dev/null 2>&1 || { echo "ERRO: gpg não encontrado (apt-get install -y gnupg). O backup contém dados de pacientes: não salvo sem criptografia." >&2; exit 1; }
if [ -z "${BACKUP_PASSPHRASE:-}" ] && [ ! -s "$PASSFILE" ]; then
  openssl rand -base64 33 > "$PASSFILE"
  chmod 600 "$PASSFILE"
  echo "Senha dos backups gerada em $PASSFILE. GUARDE-A FORA DA VPS (gerenciador de senhas): sem ela os backups não abrem."
fi

docker compose exec -T sync-contatos node -e "
const { DatabaseSync } = require('node:sqlite');
try { require('fs').unlinkSync('$TMP'); } catch {}
new DatabaseSync('/data/app.db').exec(\"VACUUM INTO '$TMP'\");
const chk = new DatabaseSync('$TMP').prepare('PRAGMA integrity_check').get();
if (Object.values(chk)[0] !== 'ok') { console.error('integrity_check falhou:', chk); process.exit(1); }
"
RAW="$DIR/.tmp-$STAMP.db"
trap 'rm -f "$RAW"; docker compose exec -T sync-contatos rm -f "$TMP" >/dev/null 2>&1 || true' EXIT
docker compose cp "sync-contatos:$TMP" "$RAW" >/dev/null

OUT="$DIR/automacoes-$STAMP.db.gpg"
if [ -n "${BACKUP_PASSPHRASE:-}" ]; then
  printf '%s' "$BACKUP_PASSPHRASE" | gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-fd 0 --symmetric --cipher-algo AES256 -o "$OUT" "$RAW"
else
  gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$PASSFILE" --symmetric --cipher-algo AES256 -o "$OUT" "$RAW"
fi
chmod 600 "$OUT"

# Rotação: mantém só os $KEEP mais recentes
ls -1t "$DIR"/automacoes-*.db.gpg 2>/dev/null | tail -n +"$((KEEP + 1))" | xargs -r rm -f

echo "Backup salvo em $OUT ($(du -h "$OUT" | cut -f1)). Mantidos os $KEEP mais recentes em $DIR/."
echo "Copie-o para FORA da VPS (ex.: rclone/scp). Para abrir: gpg -d $OUT > app.db"
echo "As Conexões dentro dele continuam cifradas com a APP_SECRET_KEY: guarde-a também."
