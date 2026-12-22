#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  Installe une BOX MAISON Comet sur un Raspberry Pi ou tout Linux avec systemd.
#
#  Le plus simple, depuis Comet (Paramètres → Confidentialité → Box maison) :
#
#    curl -fsSL https://<votre-serveur-comet>/api/box/installer.sh | sudo bash -s -- <jeton cbx_…>
#
#  Fait : installe Node si besoin, crée l'utilisateur système « comet-box », télécharge le
#  code de la box AUPRÈS DE VOTRE SERVEUR (même version que lui), installe un service qui
#  démarre seul et redémarre après une coupure, puis affiche le code de vérification.
#  Relancer la même commande (le jeton peut alors être omis) met la box à jour.
#  La box se met aussi à jour SEULE, environ une fois par heure, mais seulement vers une
#  version signée par la construction du dépôt (minuteur « comet-box-maj », clé posée dans
#  /etc/comet-box/cle-maj.pem ; voir docs/mises-a-jour-signees.md).
#
#  Options :
#    --central <url>      adresse du serveur Comet (par défaut : celui qui a servi ce script)
#    --port-local <n>     port sur le réseau de la maison (défaut 4799 ; 0 = désactivé)
#    --donnees <dossier>  données de la box (défaut /var/lib/comet-box)
#    --sans-maj-auto      pas de mise à jour automatique (--maj-auto la rétablit)
#    --desinstaller       retire le service, le code et la configuration ; GARDE les données
#    -h, --help           cette aide
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

CENTRAL_PAR_DEFAUT=""
CENTRAL="$CENTRAL_PAR_DEFAUT"
JETON=""
PORT_LOCAL=4799
DONNEES=/var/lib/comet-box
CODE=/opt/comet-box
CONF=/etc/comet-box/box.env
SERVICE=comet-box
SERVICE_MAJ=comet-box-maj
CLE_MAJ=/etc/comet-box/cle-maj.pem
ETAT_MAJ=/var/lib/comet-box-maj
UTILISATEUR=comet-box
DESINSTALLER=0
MAJ_AUTO=""

while [ $# -gt 0 ]; do
  case "$1" in
    --central) CENTRAL="$2"; shift 2 ;;
    --port-local) PORT_LOCAL="$2"; shift 2 ;;
    --donnees) DONNEES="$2"; shift 2 ;;
    --desinstaller) DESINSTALLER=1; shift ;;
    --sans-maj-auto) MAJ_AUTO=0; shift ;;
    --maj-auto) MAJ_AUTO=1; shift ;;
    -h|--help) sed -n '2,23p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//'; exit 0 ;;
    cbx_*) JETON="$1"; shift ;;
    *) echo "Argument inconnu : $1 (voir --help)" >&2; exit 1 ;;
  esac
done

dire() { printf '\n\033[1;35m▸ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓ %s\033[0m\n' "$*"; }
alerte() { printf '  \033[33m! %s\033[0m\n' "$*"; }
echec() { printf '\n\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || echec "À lancer avec sudo (le script crée un utilisateur système et un service)."
command -v systemctl >/dev/null 2>&1 || echec "systemd est introuvable : ce script vise Raspberry Pi OS, Debian, Ubuntu et apparentés."

if [ "$DESINSTALLER" -eq 1 ]; then
  dire "Désinstallation de la box"
  systemctl disable --now "$SERVICE_MAJ.timer" >/dev/null 2>&1 || true
  systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true
  rm -f "/etc/systemd/system/$SERVICE.service" "/etc/systemd/system/$SERVICE_MAJ.service" "/etc/systemd/system/$SERVICE_MAJ.timer"
  systemctl daemon-reload
  rm -rf "$CODE" "$CODE.ancien" "$CODE.nouveau" "$CODE.refusee" "$(dirname "$CONF")" "$ETAT_MAJ" "/var/cache/$SERVICE_MAJ"
  id "$UTILISATEUR" >/dev/null 2>&1 && userdel "$UTILISATEUR" 2>/dev/null || true
  ok "service, code et configuration retirés"
  # Les données sont le courrier que la box garde, peut-être le seul exemplaire : on ne les
  # efface jamais sans qu'on le demande explicitement.
  [ -d "$DONNEES" ] && alerte "données gardées dans $DONNEES (effacez-les vous-même si vous n'en voulez plus)"
  exit 0
fi

# Réinstallation / mise à jour : on reprend la configuration existante.
if [ -f "$CONF" ]; then
  # shellcheck disable=SC1090
  . "$CONF"
  [ -n "$JETON" ] || JETON="${COMET_BOX_JETON:-}"
  [ -n "$CENTRAL" ] || CENTRAL="${COMET_CENTRAL:-}"
  [ -n "$MAJ_AUTO" ] || MAJ_AUTO="${COMET_BOX_MAJ_AUTO:-}"
fi
[ -n "$MAJ_AUTO" ] || MAJ_AUTO=1
CENTRAL="${CENTRAL%/}"
[ -n "$JETON" ] || echec "Jeton de box manquant. Créez-le dans Comet : Paramètres → Confidentialité → Box maison."
case "$JETON" in cbx_*) ;; *) echec "Ce jeton ne ressemble pas à un jeton de box (cbx_…)." ;; esac
case "$CENTRAL" in https://*|http://*) ;; *) echec "Adresse du serveur Comet manquante ou invalide (--central https://…)." ;; esac
case "$PORT_LOCAL" in ''|*[!0-9]*) echec "--port-local attend un nombre." ;; esac

# ── 1. Node ──────────────────────────────────────────────────────────────────
dire "Node (22.5 ou plus récent)"
besoin_node=1
if command -v node >/dev/null 2>&1; then
  v="$(node -p 'process.versions.node')"
  maj="${v%%.*}"; reste="${v#*.}"; min="${reste%%.*}"
  if [ "$maj" -gt 22 ] || { [ "$maj" -eq 22 ] && [ "$min" -ge 5 ]; }; then besoin_node=0; ok "Node $v"; fi
fi
if [ "$besoin_node" -eq 1 ]; then
  command -v apt-get >/dev/null 2>&1 || echec "Node 22.5+ est requis et apt-get est absent : installez Node vous-même, puis relancez."
  alerte "installation de Node 24 (NodeSource)…"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl gnupg >/dev/null
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
  ok "Node $(node -p 'process.versions.node')"
fi
NODE="$(command -v node)"

# ── 2. Utilisateur et dossiers ───────────────────────────────────────────────
dire "Utilisateur système « $UTILISATEUR »"
if ! id "$UTILISATEUR" >/dev/null 2>&1; then
  useradd --system --home-dir "$DONNEES" --shell /usr/sbin/nologin "$UTILISATEUR"
  ok "créé"
else
  ok "existe déjà"
fi
# Groupe des supports amovibles (clé USB, disque) quand le système en a un.
getent group plugdev >/dev/null 2>&1 && usermod -aG plugdev "$UTILISATEUR" || true
install -d -m 700 -o "$UTILISATEUR" -g "$UTILISATEUR" "$DONNEES"

# ── 3. Code de la box, auprès du serveur ─────────────────────────────────────
dire "Téléchargement de la box depuis $CENTRAL"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
code_http="$(curl -sS -o "$tmp/paquet.tar.gz" -w '%{http_code}' -H "Authorization: Bearer $JETON" "$CENTRAL/api/box/paquet")" \
  || echec "Serveur injoignable ($CENTRAL)."
[ "$code_http" = "200" ] || echec "Le serveur refuse le téléchargement (HTTP $code_http) : jeton invalide, ou box retirée/remplacée dans Comet."
mkdir -p "$tmp/code"
tar -xzf "$tmp/paquet.tar.gz" -C "$tmp/code"
ok "version $(cat "$tmp/code/server/box/VERSION" 2>/dev/null | cut -c1-7)"

dire "Dépendances (npm ci, quelques minutes sur un Pi)"
( cd "$tmp/code/server" && npm ci --omit=dev --no-audit --no-fund --loglevel=error >/dev/null )
ok "installées"
# Remplacement d'un bloc : l'ancien code reste en place tant que le nouveau n'est pas prêt.
rm -rf "$CODE.ancien" "$CODE.nouveau" "$CODE.refusee"
[ -d "$CODE" ] && mv "$CODE" "$CODE.ancien"
mv "$tmp/code" "$CODE"
chown -R root:root "$CODE"; chmod -R a+rX,go-w "$CODE"
rm -rf "$CODE.ancien"

# ── 4. Configuration (le jeton ne vit que là, lisible par root seulement) ────────
install -d -m 755 "$(dirname "$CONF")"
umask 077
cat > "$CONF" <<CONFIG
COMET_CENTRAL=$CENTRAL
COMET_BOX_JETON=$JETON
COMET_BOX_DATA=$DONNEES
COMET_BOX_PORT_LOCAL=$PORT_LOCAL
COMET_BOX_MAJ_AUTO=$MAJ_AUTO
CONFIG
chmod 600 "$CONF"; umask 022

# Clé de vérification des mises à jour automatiques : celle du code qu'on vient d'installer.
# Ce geste-ci fait confiance au serveur (le script lui-même en vient) ; les mises à jour
# automatiques, elles, ne lui font plus confiance : elles exigent une signature de cette clé.
if [ -f "$CODE/desktop/cle-mises-a-jour.pem" ]; then
  install -m 644 -o root -g root "$CODE/desktop/cle-mises-a-jour.pem" "$CLE_MAJ"
else
  rm -f "$CLE_MAJ"
fi
# Installation à la main = nouvelle référence : la mise à jour automatique la relira.
rm -f "$ETAT_MAJ/etat.json"

# ── 5. Service ───────────────────────────────────────────────────────────────
dire "Service systemd « $SERVICE »"
cat > "/etc/systemd/system/$SERVICE.service" <<UNITE
[Unit]
Description=Box maison Comet (garde le courrier chez vous)
Wants=network-online.target
After=network-online.target

[Service]
User=$UTILISATEUR
Group=$UTILISATEUR
EnvironmentFile=$CONF
ExecStart=$NODE $CODE/server/box/index.js
Restart=always
RestartSec=10
# 3 = jeton refusé par le serveur : relancer en boucle ne le rendra pas valide.
RestartPreventExitStatus=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
# Écriture : ses données, et les supports amovibles (sauvegardes, données sur clé USB).
ReadWritePaths=$DONNEES -/media -/mnt -/run/media

[Install]
WantedBy=multi-user.target
UNITE
systemctl daemon-reload
systemctl enable --quiet "$SERVICE"
debut="$(date '+%Y-%m-%d %H:%M:%S')"
systemctl restart "$SERVICE"
ok "démarré"

# ── 5 bis. Mise à jour automatique, signée ───────────────────────────────────
cat > "/etc/systemd/system/$SERVICE_MAJ.service" <<UNITE
[Unit]
Description=Mise à jour signée de la box maison Comet
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
EnvironmentFile=$CONF
Environment=COMET_BOX_CODE=$CODE
Environment=COMET_BOX_CLE_MAJ=$CLE_MAJ
Environment=COMET_BOX_SERVICE=$SERVICE
Environment=npm_config_cache=/var/cache/$SERVICE_MAJ
ExecStart=$NODE $CODE/server/box/maj.js
StateDirectory=$SERVICE_MAJ
StateDirectoryMode=0700
CacheDirectory=$SERVICE_MAJ
# /etc et /usr en lecture seule : la mise à jour ne peut toucher ni sa clé, ni ses unités.
ProtectSystem=full
ProtectHome=true
PrivateTmp=true
TimeoutStartSec=45min
UNITE
cat > "/etc/systemd/system/$SERVICE_MAJ.timer" <<UNITE
[Unit]
Description=Cherche environ chaque heure une mise à jour signée de la box maison Comet

[Timer]
OnBootSec=10min
OnUnitActiveSec=1h
RandomizedDelaySec=15min

[Install]
WantedBy=timers.target
UNITE
systemctl daemon-reload
if [ "$MAJ_AUTO" = "1" ] && [ -f "$CLE_MAJ" ]; then
  systemctl enable --quiet --now "$SERVICE_MAJ.timer"
  ok "mise à jour automatique : active (versions signées seulement)"
else
  systemctl disable --quiet --now "$SERVICE_MAJ.timer" >/dev/null 2>&1 || true
  if [ "$MAJ_AUTO" = "1" ]; then alerte "mise à jour automatique impossible : ce serveur ne fournit pas de clé de vérification"
  else ok "mise à jour automatique : désactivée (--maj-auto pour la rétablir)"; fi
fi

# ── 6. Le code de vérification ───────────────────────────────────────────────
dire "Vérification"
code=""
for _ in $(seq 1 45); do
  # « || true » : tant que le code n'est pas dans le journal, grep ne trouve rien et rend 1 ;
  # avec pipefail, ce serait la fin du script au lieu d'une attente.
  code="$(journalctl -u "$SERVICE" --since "$debut" --no-pager -o cat 2>/dev/null | grep -o 'code de vérification : [0-9 ]*' | tail -1 | sed 's/code de vérification : //' || true)"
  [ -n "$code" ] && break
  if ! systemctl is-active --quiet "$SERVICE"; then break; fi
  sleep 2
done
if [ -n "$code" ]; then
  printf '\n  Code de vérification de la box :\n\n      \033[1m%s\033[0m\n\n' "$code"
  echo "  Comparez-le à celui affiché dans Comet (Paramètres → Confidentialité → Box maison),"
  echo "  puis confirmez dans Comet : vos appareils se relieront à la box par un canal chiffré."
else
  alerte "Pas encore de code : la box attend l'identité de votre compte. Ouvrez Comet une fois"
  alerte "(site web ou application à jour) ; le code apparaîtra sur la page de la box ci-dessous."
fi
if [ "$PORT_LOCAL" != "0" ]; then
  echo
  echo "  Page de la box sur votre réseau :"
  echo "      http://$(hostname).local:$PORT_LOCAL/"
  for ip in $(hostname -I 2>/dev/null); do case "$ip" in *:*) ;; *) echo "      http://$ip:$PORT_LOCAL/" ;; esac; done
fi
echo
ok "Box installée. Journal : journalctl -u $SERVICE -f"
