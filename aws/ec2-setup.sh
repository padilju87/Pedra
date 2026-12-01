#!/usr/bin/env bash
set -euo pipefail

# Script de ayuda para preparar una instancia Amazon Linux 2023 o Ubuntu en EC2
# y levantar Motel Pedra + PostgreSQL con Docker Compose.

if command -v dnf >/dev/null 2>&1; then
  sudo dnf update -y
  sudo dnf install -y docker git
  sudo systemctl enable --now docker
  sudo usermod -aG docker "$USER" || true
  if ! docker compose version >/dev/null 2>&1; then
    sudo mkdir -p /usr/local/lib/docker/cli-plugins
    sudo curl -SL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" \
      -o /usr/local/lib/docker/cli-plugins/docker-compose
    sudo chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  fi
elif command -v apt-get >/dev/null 2>&1; then
  sudo apt-get update -y
  sudo apt-get install -y docker.io docker-compose-v2 git
  sudo systemctl enable --now docker
  sudo usermod -aG docker "$USER" || true
fi

if [ ! -f .env ]; then
  GENERATED_DB_PASS="$(openssl rand -hex 20)"
  GENERATED_SESSION="$(openssl rand -hex 32)"
  cat > .env <<EOF
NODE_ENV=production
PORT=3000
POSTGRES_DB=motel_pedra
POSTGRES_USER=motel_pedra
POSTGRES_PASSWORD=${GENERATED_DB_PASS}
SESSION_SECRET=${GENERATED_SESSION}
EOF
  echo ".env generado con credenciales aleatorias seguras."
fi

echo "Listo. Ejecuta: docker compose up -d --build"
