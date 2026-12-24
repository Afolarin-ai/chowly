#!/usr/bin/env bash
# Start Chowly on a fresh, repeatable demo database for the QA scripts.
#
#   qa/serve-demo.sh            # http://localhost:8765
#   QA_PORT=9000 qa/serve-demo.sh
#
# Staff sign in with STAFF_PASSWORD (default "chowly-qa"); the QA scripts
# read the same variable, so set it once if you change it.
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
export STAFF_PASSWORD="${STAFF_PASSWORD:-chowly-qa}"
python -m app.demo --seed "$SEED"
exec python -m uvicorn app.main:app --port "$PORT"
