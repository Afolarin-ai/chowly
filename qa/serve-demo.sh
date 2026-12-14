#!/usr/bin/env bash
# Start Chowly on a fresh, repeatable demo database for the QA scripts.
#
#   qa/serve-demo.sh            # http://localhost:8765
#   QA_PORT=9000 qa/serve-demo.sh
#
# The database is rebuilt from scratch with a fixed seed every time, so
# screenshots and audits always start from the same data. It never touches
# chowly.db or a DATABASE_URL you have set for normal use.
set -euo pipefail

cd "$(dirname "$0")/.."
PORT="${QA_PORT:-8765}"
DB="${QA_DB:-${TMPDIR:-/tmp}/chowly-qa.db}"
SEED="${QA_SEED:-7}"

rm -f "$DB"
export DATABASE_URL="sqlite:///$DB"
python -m app.demo --seed "$SEED"
exec python -m uvicorn app.main:app --port "$PORT"
