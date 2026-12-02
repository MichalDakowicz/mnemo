#!/bin/sh
# Does link_approve's soft error reach supabase-js like a raised error, and does
# the failure counter commit? Throwaway containers only (any Docker host): sh tests/run-app-links-http.sh
set -eu
cd "$(dirname "$0")/.."
docker rm -f mnemo-linktest mnemo-linkrest >/dev/null 2>&1 || true
docker network rm mnemo-linknet >/dev/null 2>&1 || true
docker network create mnemo-linknet >/dev/null
docker run --rm -d --name mnemo-linktest --network mnemo-linknet -e POSTGRES_PASSWORD=test -v "$PWD:/t:ro" supabase/postgres:17.6.1.136 >/dev/null
cleanup() { docker rm -f mnemo-linktest mnemo-linkrest >/dev/null 2>&1; docker network rm mnemo-linknet >/dev/null 2>&1; }
trap cleanup EXIT
for _ in $(seq 1 60); do docker exec mnemo-linktest pg_isready -U postgres -h localhost >/dev/null 2>&1 && break; sleep 2; done
sleep 5
P() { docker exec mnemo-linktest psql -h localhost -v ON_ERROR_STOP=1 -q "$@"; }
P -U postgres -1 -f /t/tests/fixtures/radar_min.sql
P -U postgres -1 -f /t/migrations/20261202120000_app_links.sql >/dev/null 2>&1
P -U supabase_admin -d postgres -c "alter role authenticator password 'test';"
# the live project's auth.uid() (GoTrue migration); the bare image still has the old one
P -U supabase_admin -d postgres -c "create or replace function auth.uid() returns uuid language sql stable as \$\$ select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid \$\$;"
P -U postgres -c "insert into auth.users (id) values ('00000000-0000-0000-0000-00000000000a');"
SECRET=0123456789abcdef0123456789abcdef0123456789
docker run --rm -d --name mnemo-linkrest --network mnemo-linknet \
  -e PGRST_DB_URI="postgres://authenticator:test@mnemo-linktest:5432/postgres" \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET=$SECRET \
  postgrest/postgrest:v14.18 >/dev/null
sleep 4
JWT=$(python3 -c "
import hmac,hashlib,base64,json,time
b=lambda d: base64.urlsafe_b64encode(d).rstrip(b'=').decode()
h=b(json.dumps({'alg':'HS256','typ':'JWT'}).encode())
p=b(json.dumps({'sub':'00000000-0000-0000-0000-00000000000a','role':'authenticated','exp':int(time.time())+600}).encode())
s=b(hmac.new(b'$SECRET',(h+'.'+p).encode(),hashlib.sha256).digest())
print(h+'.'+p+'.'+s)")
REST=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' mnemo-linkrest)
C() { curl -s -w ' [HTTP %{http_code}]\n' -H 'Content-Type: application/json' "$@"; }
echo "--- link_start (anon, cf-connecting-ip)"
START=$(curl -s -H 'Content-Type: application/json' -H 'cf-connecting-ip: 203.0.113.50' -d '{"p_app":"matro","p_label":"rest","p_server_url":"https://m.example.com"}' http://$REST:3000/rpc/link_start)
echo "$START"
CODE=$(echo "$START" | python3 -c 'import sys,json;print(json.load(sys.stdin)["code"])')
echo "--- link_approve bad code (soft error)"
C -H "Authorization: Bearer $JWT" -d '{"p_code":"ZZZZ-ZZZZ"}' http://$REST:3000/rpc/link_approve
echo "--- link_claim bad secret (raised error)"
C -d "{\"p_code\":\"$CODE\",\"p_secret\":\"x\"}" http://$REST:3000/rpc/link_claim
echo "--- link_preview good code"
C -H "Authorization: Bearer $JWT" -d "{\"p_code\":\"$CODE\"}" http://$REST:3000/rpc/link_preview
echo "--- link_approve as anon"
C -d "{\"p_code\":\"$CODE\"}" http://$REST:3000/rpc/link_approve
echo "--- db: failure counter committed? requester_ip stored?"
P -U postgres -Atc "select 'failures=' || failures from private.app_link_approve_failures; select 'ip=' || requester_ip from public.app_link_codes;"
