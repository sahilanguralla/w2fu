#!/usr/bin/env bash
set -euo pipefail

# Idempotent PostgreSQL bootstrap script for w2fu.
# Intended for /docker-entrypoint-initdb.d/ (or manual re-run by DBA/superuser).
# Creates the least-privilege non-superuser role (w2fu_app), applies schema as owner,
# and grants DML-only privileges (SELECT, INSERT, UPDATE, DELETE + sequence USAGE, SELECT).

APP_USER="${DATABASE_USER:-w2fu_app}"
APP_DB="${DATABASE_NAME:-${POSTGRES_DB:-w2fu}}"
OWNER_USER="${POSTGRES_USER:-postgres}"
APP_PASSWORD="${DATABASE_PASSWORD:-}"

if [[ -z "${APP_PASSWORD}" ]]; then
    echo "ERROR: DATABASE_PASSWORD must be set before initializing PostgreSQL role." >&2
    exit 1
fi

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

psql_admin() {
    psql -v ON_ERROR_STOP=1 --username "${OWNER_USER}" "$@"
}

# 1. Create or update non-superuser application role idempotently
psql_admin --dbname postgres \
    -v app_user="${APP_USER}" \
    -v app_password="${APP_PASSWORD}" <<'EOSQL'
SELECT CASE
    WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
    THEN format(
        'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L',
        :'app_user', :'app_password'
    )
    ELSE format(
        'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L',
        :'app_user', :'app_password'
    )
END \gexec
EOSQL

# 2. Ensure target database exists and is owned by OWNER_USER (not APP_USER)
psql_admin --dbname postgres \
    -v app_db="${APP_DB}" \
    -v owner_user="${OWNER_USER}" <<'EOSQL'
SELECT format('CREATE DATABASE %I OWNER %I', :'app_db', :'owner_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'app_db') \gexec
EOSQL

# 3. Apply idempotent migrations as OWNER_USER if located
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MIGRATIONS_DIR=""
for candidate in \
    "${MIGRATIONS_DIR:-}" \
    "/opt/migrations" \
    "${SCRIPT_DIR}/../src/migrations"; do
    if [[ -n "${candidate}" && -d "${candidate}" ]]; then
        MIGRATIONS_DIR="${candidate}"
        break
    fi
done

if [[ -n "${MIGRATIONS_DIR}" ]]; then
    for migration in "${MIGRATIONS_DIR}"/*.sql; do
        if [[ -f "${migration}" ]]; then
            psql_admin --dbname "${APP_DB}" -f "${migration}"
        fi
    done
else
    for candidate in \
        "${SCHEMA_FILE:-}" \
        "/docker-entrypoint-initdb.d/02-001_phase1_schema.sql" \
        "/docker-entrypoint-initdb.d/001_phase1_schema.sql"; do
        if [[ -n "${candidate}" && -f "${candidate}" ]]; then
            psql_admin --dbname "${APP_DB}" -f "${candidate}"
        fi
    done
fi

# 4. Enforce least-privilege DML-only grants in APP_DB
psql_admin --dbname "${APP_DB}" \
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
