#!/bin/sh
# Runs the app_links tests on a throwaway supabase/postgres container. Never a real project.
# Usage (on any Docker host, from mnemo/supabase): sh tests/run-app-links.sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
name=mnemo-linktest
docker rm -f "$name" >/dev/null 2>&1 || true
docker run --rm -d --name "$name" -e POSTGRES_PASSWORD=test -v "$here:/t:ro" supabase/postgres:17.6.1.136 >/dev/null
trap 'docker rm -f "$name" >/dev/null 2>&1' EXIT
for _ in $(seq 1 60); do docker exec "$name" pg_isready -U postgres -h localhost >/dev/null 2>&1 && break; sleep 2; done
sleep 5
psql() { docker exec "$name" psql -h localhost -v ON_ERROR_STOP=1 -q "$@"; }

psql -U postgres -1 -f /t/tests/fixtures/radar_min.sql
# as on the live project: Radar's tables belong to supabase_admin, pg_cron is installed
psql -U supabase_admin -d postgres -c "
  alter table public.movies owner to supabase_admin; alter table public.activity owner to supabase_admin;
  grant all on public.movies, public.activity to postgres;
  create extension if not exists pg_cron; create extension if not exists dblink with schema extensions;
  grant usage on schema cron to postgres; grant all on all tables in schema cron to postgres;"
for i in 1 2; do  # twice: idempotency
  out=$(psql -U postgres -1 -f /t/migrations/20261202120000_app_links.sql 2>&1) || { echo "$out"; exit 1; }
  echo "$out" | grep -v -e NOTICE -e 'already a transaction' -e 'no transaction in progress' || true
  echo "APPLY$i OK"
done
if out=$(psql -U postgres -v linkhost="$(docker exec "$name" hostname -i | cut -d" " -f1)" -f /t/tests/app_links.test.sql 2>&1); then rc=0; else rc=$?; fi
echo "$out" | grep -v -e dblink -e '^-*$' -e '^ OK$' -e '^(1 row)$' | sed 's/^psql:[^ ]* NOTICE:  //'
exit $rc
