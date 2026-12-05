#!/usr/bin/env bash
set -Eeuo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

if [[ ! -f apps/web/package.json ]]; then
  echo "Missing apps/web/package.json; add the Vite frontend before starting the app." >&2
  exit 1
fi
if [[ ! -f apps/api/main.py ]]; then
  echo "Missing apps/api/main.py; expected the FastAPI entrypoint apps.api.main:app." >&2
  exit 1
fi

if [[ ! -d apps/web/node_modules ]]; then
  if [[ -f apps/web/package-lock.json ]]; then
    npm ci --prefix apps/web
  else
    npm install --prefix apps/web
  fi
fi

if [[ ! -x .venv/bin/python ]]; then
  python3 -m venv .venv
fi
if [[ -f apps/api/requirements.txt ]]; then
  .venv/bin/python -m pip install -r apps/api/requirements-dev.txt
else
  .venv/bin/python -m pip install fastapi uvicorn
fi

npm --prefix apps/web run build

if [[ "${1:-}" == "--preview" ]]; then
  exec .venv/bin/python -m uvicorn serve:app --host 0.0.0.0 --port 3000
fi

.venv/bin/python -m uvicorn apps.api.main:app --host 127.0.0.1 --port 8000 &
api_pid=$!
npm --prefix apps/web run dev -- --host 127.0.0.1 --port 5173 --strictPort &
web_pid=$!
trap 'kill "$api_pid" "$web_pid" 2>/dev/null || true' EXIT INT TERM
echo "Frontend: http://localhost:5173  API: http://localhost:8000"
wait -n "$api_pid" "$web_pid"
