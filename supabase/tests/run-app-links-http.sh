#!/bin/sh
# Through a real PostgREST: link_approve's soft errors must reach supabase-js exactly like a
# raised error (HTTP 400, PostgREST error body) and the failure counter must still commit.
# Throwaway containers only (any Docker host, from mnemo/supabase): sh tests/run-app-links-http.sh
set -eu
cd "$(dirname "$0")/.."
docker rm -f mnemo-linktest mnemo-linkrest >/dev/null 2>&1 || true
docker network rm mnemo-linknet >/dev/null 2>&1 || true
docker network create mnemo-linknet >/dev/null
docker run --rm -d --name mnemo-linktest --network mnemo-linknet -e POSTGRES_PASSWORD=test -v "$PWD:/t:ro" supabase/postgres:17.6.1.136 >/dev/null
cleanup() { docker rm -f mnemo-linktest mnemo-linkrest >/dev/null 2>&1; docker network rm mnemo-linknet >/dev/null 2>&1; }
trap cleanup EXIT
fail() { echo "FAIL: $*"; exit 1; }

ready=
for _ in $(seq 1 90); do
  if docker exec mnemo-linktest psql -U postgres -h localhost -Atc 'select 1' >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[ -n "$ready" ] || fail "database never became ready"
P() { docker exec mnemo-linktest psql -h localhost -v ON_ERROR_STOP=1 -q "$@"; }
P -U postgres -1 -f /t/tests/fixtures/radar_min.sql
for f in 20261202120000_app_links 20261203120000_movie_saves_retention 20261204120000_app_link_minutes; do
  P -U postgres -1 -f /t/migrations/$f.sql >/dev/null 2>&1 || fail "migration $f did not apply"
done
P -U supabase_admin -d postgres -c "alter role authenticator password 'test';"
# the live project's auth.uid() (GoTrue migration); the bare image still has the old one
P -U supabase_admin -d postgres -c "create or replace function auth.uid() returns uuid language sql stable as \$\$ select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid \$\$;"
P -U postgres -c "insert into auth.users (id) values ('00000000-0000-0000-0000-00000000000a');"

SECRET=0123456789abcdef0123456789abcdef0123456789
docker run --rm -d --name mnemo-linkrest --network mnemo-linknet \
  -e PGRST_DB_URI="postgres://authenticator:test@mnemo-linktest:5432/postgres" \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET=$SECRET \
  postgrest/postgrest:v14.18 >/dev/null
REST=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' mnemo-linkrest)
ready=
for _ in $(seq 1 60); do
  [ "$(curl -s -o /dev/null -w '%{http_code}' "http://$REST:3000/")" = 200 ] && { ready=1; break; }
  sleep 1
done
[ -n "$ready" ] || fail "PostgREST never became ready"

JWT=$(python3 -c "
import hmac,hashlib,base64,json,time
b=lambda d: base64.urlsafe_b64encode(d).rstrip(b'=').decode()
h=b(json.dumps({'alg':'HS256','typ':'JWT'}).encode())
p=b(json.dumps({'sub':'00000000-0000-0000-0000-00000000000a','role':'authenticated','exp':int(time.time())+600}).encode())
s=b(hmac.new(b'$SECRET',(h+'.'+p).encode(),hashlib.sha256).digest())
print(h+'.'+p+'.'+s)")

# call <expected-status> <python check on json body `j`> <description> curl-args…
call() {
  want=$1; check=$2; what=$3; shift 3
  body=$(curl -s -w '\n%{http_code}' -H 'Content-Type: application/json' "$@")
  code=$(printf '%s' "$body" | tail -n1); json=$(printf '%s' "$body" | sed '$d')
  [ "$code" = "$want" ] || fail "$what: HTTP $code (want $want): $json"
  printf '%s' "$json" | python3 -c "import sys,json; j=json.load(sys.stdin); sys.exit(0 if ($check) else 1)" \
    || fail "$what: unexpected body $json"
  echo "ok - $what"
  LAST=$json
}

call 200 "len(j['secret']) == 43" "link_start (anon)" \
  -H 'cf-connecting-ip: 203.0.113.50' -d '{"p_app":"matro","p_label":"rest","p_server_url":"https://m.example.com"}' \
  "http://$REST:3000/rpc/link_start"
CODE=$(printf '%s' "$LAST" | python3 -c 'import sys,json;print(json.load(sys.stdin)["code"])')
call 400 "j == {'code':'P0001','message':'invalid_code','details':None,'hint':None}" "link_approve bad code: 400 with a raised-error body" \
  -H "Authorization: Bearer $JWT" -d '{"p_code":"ZZZZ-ZZZZ"}' "http://$REST:3000/rpc/link_approve"
call 400 "j['code'] == 'P0001' and j['message'] == 'invalid_code'" "link_claim bad secret: raised error, same shape" \
  -d "{\"p_code\":\"$CODE\",\"p_secret\":\"x\"}" "http://$REST:3000/rpc/link_claim"
call 200 "j['app'] == 'matro' and j['scopes'] == ['read','write']" "link_preview good code" \
  -H "Authorization: Bearer $JWT" -d "{\"p_code\":\"$CODE\"}" "http://$REST:3000/rpc/link_preview"
call 401 "j['code'] == '42501'" "link_approve as anon is refused" \
  -d "{\"p_code\":\"$CODE\"}" "http://$REST:3000/rpc/link_approve"

[ "$(P -U postgres -Atc 'select failures from private.app_link_approve_failures')" = 1 ] \
  || fail "the failed approve was not counted (rolled back?)"
echo "ok - the soft error committed its failure count"
[ "$(P -U postgres -Atc 'select requester_ip from public.app_link_codes')" = 203.0.113.50 ] \
  || fail "cf-connecting-ip was not recorded"
echo "ok - cf-connecting-ip recorded"
echo "HTTP CHECKS PASSED"
