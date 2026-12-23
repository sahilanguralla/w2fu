#!/usr/bin/env bash
set -euo pipefail

# Applies all idempotent SQL migrations as Postgres superuser and enforces DML-only grants for w2fu_app.
APP_USER="${DATABASE_USER:-w2fu_app}"
APP_DB="${DATABASE_NAME:-${POSTGRES_DB:-w2fu}}"
OWNER_USER="${POSTGRES_USER:-postgres}"

if [[ ! "${APP_USER}" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then
    echo "ERROR: Invalid DATABASE_USER identifier: ${APP_USER}" >&2
    exit 1
fi

if [[ ! "${APP_DB}" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then
    echo "ERROR: Invalid DATABASE_NAME identifier: ${APP_DB}" >&2
    exit 1
fi

if [[ ! "${OWNER_USER}" =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]]; then
    echo "ERROR: Invalid POSTGRES_USER identifier: ${OWNER_USER}" >&2
    exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATIONS_DIR="${MIGRATIONS_DIR:-/opt/migrations}"
if [[ ! -d "${MIGRATIONS_DIR}" ]]; then
    MIGRATIONS_DIR="${SCRIPT_DIR}/../apps/api/migrations"
fi

for migration in "${MIGRATIONS_DIR}"/*.sql; do
    if [[ -f "${migration}" ]]; then
        echo "Applying migration $(basename "${migration}")..."
        psql -v ON_ERROR_STOP=1 --username "${OWNER_USER}" --dbname "${APP_DB}" -f "${migration}"
    fi
done

psql -v ON_ERROR_STOP=1 --username "${OWNER_USER}" --dbname "${APP_DB}" \
    -v app_db="${APP_DB}" \
    -v app_user="${APP_USER}" \
    -v owner_user="${OWNER_USER}" <<'EOSQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'app_db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'app_db', :'app_user') \gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'app_user') \gexec
SELECT format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', :'app_user') \gexec
SELECT format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', :'app_user') \gexec
SELECT format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
    :'owner_user', :'app_user'
) \gexec
SELECT format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I',
    :'owner_user', :'app_user'
) \gexec
EOSQL
