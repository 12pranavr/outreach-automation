#!/usr/bin/env bash
# Usage: ./run-sql.sh file.sql   or   echo "select 1" | ./scripts_sql.sh -
# Runs SQL on the project through the Supabase Management API (port 5432 is blocked here).
set -euo pipefail
cd "$(dirname "$0")"; set -a; . ./.env; set +a
# python3 in the cloud; on Windows python3 is a Store stub that fails, so fall back to python
PY=python3; "$PY" -c "" 2>/dev/null || PY=python
sql=$(cat "${1:--}")
# Read the SQL as UTF-8 explicitly: Windows Python would otherwise read it as cp1252 and garble ’ – —
"$PY" -c 'import json,sys; print(json.dumps({"query": sys.stdin.buffer.read().decode("utf-8")}))' <<<"$sql" |
  curl -sS -X POST "https://api.supabase.com/v1/projects/$SUPABASE_PROJECT_REF/database/query" \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H "Content-Type: application/json" --data-binary @-
echo
