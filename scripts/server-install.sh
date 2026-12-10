#!/usr/bin/env bash
# Installs or updates Fluid Embed (API + console) on a Debian/Ubuntu server, as a systemd service.
#
#   scp fluid-embed.zip root@<server>:/root/
#   ssh root@<server> 'unzip -oq /root/fluid-embed.zip -d /root/fe-src && bash /root/fe-src/fluid-embed/scripts/server-install.sh'
#
# Safe to run again for an update: settings, issued API keys, the registered factory and the
# activity history live outside the code folder and are kept.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
APP=/opt/fluid-embed
DATA=/var/lib/fluid-embed
ENVF=/etc/fluid-embed.env
PORT="${PORT:-8787}"
SVC=fluid-embed

if ! command -v node >/dev/null || [ "$(node -p 'Number(process.versions.node.split(".")[0])')" -lt 20 ]; then
  echo "Installing Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y nodejs >/dev/null
fi
NODE="$(command -v node)"

id -u fluidembed >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin fluidembed
mkdir -p "$APP" "$DATA"
# code only: never touch runtime state
tar -C "$SRC" --exclude=node_modules --exclude=data --exclude=deployments.local.json --exclude=contracts/out --exclude=contracts/cache -cf - . | tar -C "$APP" -xf -
cd "$APP"
npm ci --omit=dev --no-audit --no-fund >/dev/null
chown -R fluidembed:fluidembed "$DATA"

if [ ! -f "$ENVF" ]; then
  umask 077
  cat > "$ENVF" <<ENV
PORT=$PORT
DATA_DIR=$DATA
DEPLOYMENTS_FILE=$DATA/deployments.json
# signs every action response; its address is what integrators pin
SIGNER_PRIVATE_KEY=0x$(openssl rand -hex 32)
# public endpoint by default; replace with a paid one before real use
# RPC_URL_1=
# behind a reverse proxy: listen on localhost only, trust its X-Forwarded-For, and say where the public URL is
# HOST=127.0.0.1
# TRUST_PROXY=1
# PUBLIC_URL=https://example.com
ENV
  echo "Wrote $ENVF"
fi

cat > /etc/systemd/system/$SVC.service <<UNIT
[Unit]
Description=Fluid Embed API and console
After=network-online.target
Wants=network-online.target

[Service]
User=fluidembed
WorkingDirectory=$APP
EnvironmentFile=$ENVF
ExecStart=$NODE $APP/node_modules/tsx/dist/cli.mjs src/server.ts
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now $SVC >/dev/null 2>&1
systemctl restart $SVC

# open the port only when the service is meant to be reached directly
if ! grep -q "^HOST=127.0.0.1" "$ENVF" && command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then ufw allow "$PORT"/tcp >/dev/null; fi

for i in $(seq 1 30); do curl -fs "localhost:$PORT/v1/chains" >/dev/null && break; sleep 1; done
if curl -fs "localhost:$PORT/v1/chains" >/dev/null; then
  IP="$(curl -fs -m 5 https://api.ipify.org || hostname -I | awk '{print $1}')"
  echo "Fluid Embed is running:  http://$IP:$PORT"
  echo "One-time setup page:     http://$IP:$PORT/#/setup"
  echo "Logs:                    journalctl -u $SVC -f"
else
  echo "The service did not come up. Check: journalctl -u $SVC -n 50"; exit 1
fi
