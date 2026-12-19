#!/bin/bash
set -e

SERVICE_NAME="homeserver"
APP_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN=$(which node)

echo "[1/3] Membuat service systemd di /etc/systemd/system/${SERVICE_NAME}.service ..."
cat <<EOF > /etc/systemd/system/${SERVICE_NAME}.service
[Unit]
Description=Home Server Dashboard - Dalang Store
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=${APP_DIR}
ExecStart=${NODE_BIN} ${APP_DIR}/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production
Environment=PORT=3000

[Install]
WantedBy=multi-user.target
EOF

echo "[2/3] Mengaktifkan auto-start saat boot (tahan mati lampu)..."
systemctl daemon-reload
systemctl enable ${SERVICE_NAME}
systemctl restart ${SERVICE_NAME}

echo "[3/3] Selesai! Cek status dengan: systemctl status ${SERVICE_NAME}"
echo "Akses dashboard di: http://$(hostname -I | awk '{print $1}'):3000"
