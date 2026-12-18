-- Tests for migrations/*_app_links.sql. Throwaway database only, never a real project.
-- Run everything (container, fixture, migration twice, this file) with:
--   sh supabase/tests/run-app-links.sh
-- Each passing check prints "ok N - name"; the first failure stops the run.

\set ON_ERROR_STOP on
set client_min_messages = notice;

create schema if not exists tests;
grant usage on schema tests to public;
create or replace function tests.ok(p_name text) returns void language plpgsql as $$
declare n int := coalesce(nullif(current_setting('t.n', true), ''), '0')::int + 1;
begin
  perform set_config('t.n', n::text, false);
  raise notice 'ok % - %', n, p_name;
end $$;
create or replace function tests.get(p_key text) returns text language sql as $$
  select current_setting('t.' || p_key, true)
$$;
create or replace function tests.put(p_key text, p_value text) returns void language sql as $$
  select set_config('t.' || p_key, p_value, false)
$$;
-- run as a signed-in user inside the current transaction
create or replace function tests.as_user(p_uid uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', p_uid::text, true);
  perform set_config('role', 'authenticated', true);
end $$;
-- a link_approve / link_preview soft error: the PostgREST body plus HTTP 400
create or replace function tests.soft(p_result jsonb, p_kind text) returns boolean language sql as $$
  select p_result ->> 'message' = p_kind and p_result ->> 'code' = 'P0001'
     and current_setting('response.status', true) = '400'
$$;
grant execute on all functions in schema tests to public;

-- seed. A: films 603, 100 (completed_at only), 101 (epoch-ms log), 550 twice; shows 1399
-- (legacy flat season 2 score) and 1400 (3 episodes, legacy log). B: film 603.
insert into auth.users (id) values
  ('00000000-0000-0000-0000-00000000000a'), ('00000000-0000-0000-0000-00000000000b');
insert into public.profiles (id, username, display_name) values
  ('00000000-0000-0000-0000-00000000000a', 'ann', 'Ann'), ('00000000-0000-0000-0000-00000000000b', 'bob', null);
insert into public.movies (user_id, tmdb_id, type, title, ratings, watched, times_watched, completed_at, watch_dates,
                           number_of_episodes, episode_watch_dates, episodes_watched, notes, added_at) values
  ('00000000-0000-0000-0000-00000000000a', 603, 'movie', 'The Matrix', '{}', false, 0, null, '[]', null, '{}', '{}', null, now() - interval '30 days'),
  ('00000000-0000-0000-0000-00000000000a', 1399, 'tv', 'Game of Thrones',
   '{"overall": 0, "seasons": {"1": {"story": 4, "overall": 4}, "2": 4.5}}', false, 0, null, '[]', null, '{}', '{}', null, now() - interval '30 days'),
  ('00000000-0000-0000-0000-00000000000a', 1400, 'tv', 'Short Show', '{}', false, 0, null, '[]', 3,
   '{"s1e1": 1700000000000, "s1e3": "2026-01-01T00:00:00.000Z", "s1e4": "today"}', '{"s1e1": true}', null, now() - interval '30 days'),
  ('00000000-0000-0000-0000-00000000000a', 100, 'movie', 'Legacy Film', '{}', true, 1, '2020-05-01T12:00:00Z', '[]', null, '{}', '{}', null, now() - interval '30 days'),
  ('00000000-0000-0000-0000-00000000000a', 101, 'movie', 'Epoch Film', '{}', true, 1, null, '[1700000000000, "now"]', null, '{}', '{}', null, now() - interval '30 days'),
  ('00000000-0000-0000-0000-00000000000a', 550, 'movie', 'Fight Club', '{}', false, 0, null, '[]', null, '{}', '{}', 'canonical', now() - interval '20 days'),
  ('00000000-0000-0000-0000-00000000000a', 550, 'movie', 'Fight Club', '{}', false, 0, null, '[]', null, '{}', '{}', 'duplicate', now() - interval '1 day'),
  ('00000000-0000-0000-0000-00000000000b', 603, 'movie', 'The Matrix', '{}', false, 0, null, '[]', null, '{}', '{}', null, now() - interval '30 days');

-- ------------------------------------------------------------ grants (finding 1)

do $$
declare t text;
begin
  foreach t in array array['public.app_links', 'public.app_link_codes', 'public.app_link_library', 'public.app_link_events',
                           'private.title_sync', 'private.rating_clock', 'private.app_link_approve_failures', 'private.app_link_budget', 'private.movie_saves'] loop
    assert not has_table_privilege('anon', t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'), 'anon ' || t;
    assert not has_table_privilege('authenticated', t, 'INSERT,DELETE,TRUNCATE,REFERENCES,TRIGGER'), 'authenticated ' || t;
  end loop;
  assert has_table_privilege('authenticated', 'public.app_links', 'SELECT')
     and has_table_privilege('authenticated', 'public.app_link_library', 'SELECT')
     and not has_table_privilege('authenticated', 'public.app_link_codes', 'SELECT')
     and not has_table_privilege('authenticated', 'public.app_link_events', 'SELECT');
  assert has_column_privilege('authenticated', 'public.app_links', 'revoked_at', 'UPDATE')
     and not has_column_privilege('authenticated', 'public.app_links', 'label', 'UPDATE')
     and not has_column_privilege('authenticated', 'public.app_links', 'token_hash', 'UPDATE');
  assert (select bool_and(c.relrowsecurity) from pg_class c
           where c.oid in ('public.app_links'::regclass, 'public.app_link_codes'::regclass,
                           'public.app_link_library'::regclass, 'public.app_link_events'::regclass));
  perform tests.ok('anon has no table rights; authenticated may only read links/library and set revoked_at; RLS on');
end $$;

-- ------------------------------------------------------------ link flow

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_start('matro', 'Living room', 'https://matro.example.com');
  assert r ->> 'code' ~ '^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$', r::text;
  assert length(r ->> 'secret') = 43 and r ->> 'secret' ~ '^[A-Za-z0-9_-]+$', r::text;
  assert (r ->> 'expires_at')::timestamptz between now() + interval '9 minutes' and now() + interval '11 minutes';
  perform tests.put('code', r ->> 'code');
  perform tests.put('secret', r ->> 'secret');
  perform tests.ok('link_start returns XXXX-XXXX code, 43-char secret, 10 min expiry');

  begin perform public.link_start('plex', null, null); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_start('matro', null, 'javascript:alert(1)'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  perform tests.ok('link_start rejects bad app and bad server_url');

  r := public.link_claim(tests.get('code'), tests.get('secret'));
  assert r = '{"status": "pending"}', r::text;
  begin perform public.link_claim(tests.get('code'), tests.get('secret')); raise exception 'no error';
  exception when others then assert sqlerrm = 'rate_limited', sqlerrm; end;
  perform tests.ok('claim before approval is pending; polling faster than 1/s is rate_limited');

  begin
    perform public.link_claim(tests.get('code'),
      case when left(tests.get('secret'), 1) = 'A' then 'B' else 'A' end || substr(tests.get('secret'), 2));
    raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_code', sqlerrm; end;
  begin perform public.link_claim('ZZZZ-ZZZZ', tests.get('secret')); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_code', sqlerrm; end;
  perform tests.ok('wrong secret or unknown code is invalid_code');

  begin perform public.link_approve(tests.get('code')); raise exception 'no error';
  exception when insufficient_privilege then null; end;
  begin perform public.link_preview(tests.get('code')); raise exception 'no error';
  exception when insufficient_privilege then null; end;
  perform tests.ok('anon cannot execute link_approve or link_preview');
end $$;

do $$
declare r jsonb;
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  r := public.link_preview(lower(replace(tests.get('code'), '-', '')));
  assert r - 'expires_at' = '{"app": "matro", "label": "Living room", "server_url": "https://matro.example.com",
                              "scopes": ["read", "write"]}', r::text;
  assert (r ->> 'expires_at')::timestamptz > now();
  reset role;
  assert (select user_id from public.app_link_codes where code = replace(tests.get('code'), '-', '')) is null;
  perform tests.ok('link_preview shows app, label, server_url, scopes, expires_at and binds nothing');
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');

  r := public.link_approve(lower(replace(tests.get('code'), '-', '')));
  assert r = '{"app": "matro", "label": "Living room", "server_url": "https://matro.example.com"}', r::text;
  perform tests.ok('A approves (lowercase, no dash accepted)');

  assert tests.soft(public.link_preview(tests.get('code')), 'invalid_code');
  perform tests.ok('an approved code no longer previews');
end $$;

do $$
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  assert tests.soft(public.link_approve(tests.get('code')), 'invalid_code');
  perform tests.ok('B cannot approve a code A approved (400 invalid_code)');
end $$;

update public.app_link_codes set last_polled_at = null;
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_claim(tests.get('code'), tests.get('secret'));
  assert r ->> 'status' = 'linked' and r ->> 'user_id' = '00000000-0000-0000-0000-00000000000a'
     and r ->> 'display_name' = 'Ann' and length(r ->> 'token') = 43, r::text;
  perform tests.put('tokenA', r ->> 'token');
  perform tests.ok('claim after approval returns token, user_id, display_name');

  r := public.link_claim(tests.get('code'), tests.get('secret'));
  assert r = '{"status": "linked"}', r::text;
  perform tests.ok('second claim is linked without a token');
end $$;

do $$
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  assert tests.soft(public.link_approve(tests.get('code')), 'invalid_code');
  perform tests.ok('a claimed code is single use');
end $$;

do $$
declare l public.app_links;
begin
  select * into l from public.app_links where user_id = '00000000-0000-0000-0000-00000000000a';
  assert l.token_hash = encode(sha256(convert_to(tests.get('tokenA'), 'UTF8')), 'hex');
  assert l.scopes = array['read', 'write'] and l.app = 'matro';
  assert not exists (select 1 from public.app_links where token_hash = tests.get('tokenA'));
  assert not exists (select 1 from public.app_link_codes where secret_hash = tests.get('secret'));
  perform tests.ok('only sha256 hex of token and secret is stored');
end $$;

-- expired: one never approved, one approved but not claimed in time (finding 5)
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_start('matro', null, 'https://matro.example.com');
  perform tests.put('code2', r ->> 'code');
  perform tests.put('secret2', r ->> 'secret');
  r := public.link_start('matro', null, 'https://matro.example.com');
  perform tests.put('code4', r ->> 'code');
  perform tests.put('secret4', r ->> 'secret');
end $$;
do $$ begin perform tests.as_user('00000000-0000-0000-0000-00000000000a'); perform public.link_approve(tests.get('code4')); end $$;
update public.app_link_codes set expires_at = now() - interval '1 minute'
 where code in (replace(tests.get('code2'), '-', ''), replace(tests.get('code4'), '-', ''));
do $$
begin
  set local role anon;
  assert public.link_claim(tests.get('code2'), tests.get('secret2')) = '{"status": "expired"}';
  assert public.link_claim(tests.get('code4'), tests.get('secret4')) = '{"status": "expired"}';
  perform tests.ok('unclaimed code past expires_at is expired, approved or not');
end $$;
do $$
begin
  assert (select count(*) from public.app_links) = 1;
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  assert tests.soft(public.link_approve(tests.get('code2')), 'code_expired');
  assert tests.soft(public.link_approve(tests.get('code4')), 'code_expired');
  assert tests.soft(public.link_preview(tests.get('code2')), 'code_expired');
  assert tests.soft(public.link_preview(tests.get('code4')), 'code_expired'); -- approved, then expired
  perform tests.ok('expired code (approved or not): no link made, approve/preview say code_expired');
end $$;

-- B links too (for isolation tests)
delete from private.app_link_approve_failures;
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_start('matro', 'Bob', 'https://bob.example.com');
  perform tests.put('code3', r ->> 'code');
  perform tests.put('secret3', r ->> 'secret');
end $$;
do $$ begin perform tests.as_user('00000000-0000-0000-0000-00000000000b'); perform public.link_approve(tests.get('code3')); end $$;
do $$
begin
  set local role anon;
  perform tests.put('tokenB', public.link_claim(tests.get('code3'), tests.get('secret3')) ->> 'token');
  assert length(tests.get('tokenB')) = 43;
end $$;

-- ------------------------------------------------------------ abuse limits (findings 4, re-review 5/6)

do $$
declare r jsonb;
begin
  set local role anon;
  perform set_config('request.headers', '{"cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "10.9.9.9"}', true);
  for i in 1..10 loop perform public.link_start('matro', null, 'https://matro.example.com'); end loop;
  begin perform public.link_start('matro', null, 'https://matro.example.com'); raise exception 'no error';
  exception when others then assert sqlerrm = 'rate_limited', sqlerrm; end;
  perform set_config('request.headers', '{"cf-connecting-ip": "203.0.113.10"}', true);
  perform public.link_start('matro', null, 'https://matro.example.com');
  -- x-forwarded-for alone is client-controlled and ignored
  perform set_config('request.headers', '{"x-forwarded-for": "198.51.100.7, 10.0.0.1"}', true);
  r := public.link_start('matro', null, 'https://matro.example.com');
  perform tests.put('code5', r ->> 'code');
end $$;
do $$
begin
  assert (select count(*) from public.app_link_codes where requester_ip = '203.0.113.9') = 10;
  assert (select n from private.app_link_budget where key = 'ip:203.0.113.9') = 10; -- the refused 11th was rolled back
  assert (select requester_ip from public.app_link_codes where code = replace(tests.get('code5'), '-', '')) is null;
  assert not exists (select 1 from private.app_link_budget where key like '%198.51.100.7%');
  perform tests.ok('10 codes per cf-connecting-ip per 10 min; x-forwarded-for is not trusted');
end $$;

update private.app_link_budget set n = 500 where key = 'global';
do $$
begin
  set local role anon;
  begin perform public.link_start('matro', null, 'https://matro.example.com'); raise exception 'no error';
  exception when others then assert sqlerrm = 'rate_limited', sqlerrm; end;
  perform tests.ok('500 codes in all per 10 min');
end $$;
update private.app_link_budget set window_start = now() - interval '11 minutes' where key = 'global';
do $$
begin
  set local role anon;
  perform public.link_start('matro', null, 'https://matro.example.com');
end $$;
do $$
begin
  assert (select n from private.app_link_budget where key = 'global') = 1;
  perform tests.ok('a budget window resets after 10 minutes');
end $$;

-- two sessions racing for the last code of an IP budget: the second waits and is refused
update private.app_link_budget set n = 9, window_start = now() where key = 'ip:203.0.113.9';
select extensions.dblink_connect('w1', format('host=%s dbname=postgres user=postgres password=test', :'linkhost'));
select extensions.dblink_connect('w2', format('host=%s dbname=postgres user=postgres password=test', :'linkhost'));
select extensions.dblink_exec('w1', 'begin');
select * from extensions.dblink('w1', $q$select set_config('request.headers', '{"cf-connecting-ip": "203.0.113.9"}', false)::text$q$) as t(x text);
select * from extensions.dblink('w2', $q$select set_config('request.headers', '{"cf-connecting-ip": "203.0.113.9"}', false)::text$q$) as t(x text);
select * from extensions.dblink('w1', $q$select public.link_start('matro', null, 'https://matro.example.com')::text$q$) as t(r text);
select extensions.dblink_send_query('w2', $q$select public.link_start('matro', null, 'https://matro.example.com')::text$q$);
select pg_sleep(0.5);
do $$ begin assert extensions.dblink_is_busy('w2') = 1, 'second link_start should wait on the budget row'; end $$;
select extensions.dblink_exec('w1', 'commit');
select * from extensions.dblink_get_result('w2', false) as t(r text);
do $$
begin
  assert extensions.dblink_error_message('w2') like '%rate_limited%', extensions.dblink_error_message('w2');
  assert (select n from private.app_link_budget where key = 'ip:203.0.113.9') = 10;
  perform tests.ok('concurrent link_start calls share one atomic budget');
end $$;
select * from extensions.dblink_get_result('w2', false) as t(r text); -- drain

insert into public.app_link_codes (code, app, server_url, secret_hash, expires_at)
values ('OLDCODE1', 'matro', 'https://x.example.com', 'x', now() - interval '2 days');
insert into private.app_link_approve_failures values ('00000000-0000-0000-0000-0000000000ff', now() - interval '2 days', 3);
insert into private.app_link_budget values ('ip:192.0.2.1', now() - interval '2 days', 4);
select private.app_link_sweep(100);
do $$
begin
  assert not exists (select 1 from public.app_link_codes where code = 'OLDCODE1');
  assert not exists (select 1 from private.app_link_approve_failures where user_id = '00000000-0000-0000-0000-0000000000ff');
  assert not exists (select 1 from private.app_link_budget where key = 'ip:192.0.2.1');
  assert exists (select 1 from public.app_link_codes where code = replace(tests.get('code5'), '-', ''));
  assert (select command from cron.job where jobname = 'app-link-sweep') = 'select private.app_link_sweep(10000)';
  assert (select count(*) from cron.job where jobname = 'app-link-sweep') = 1; -- re-apply did not duplicate it
  perform tests.ok('sweep drops day-old codes and counters; pg_cron runs it (scheduled once), not the request path');
end $$;

do $$
declare r jsonb;
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  for i in 1..10 loop
    assert tests.soft(public.link_approve('ZZZZ-ZZZ' || substr('ABCDEFGHJK', i, 1)), 'invalid_code');
  end loop;
  assert tests.soft(public.link_approve(tests.get('code5')), 'rate_limited');
  assert tests.soft(public.link_preview(tests.get('code5')), 'rate_limited');
end $$;
do $$
begin
  assert (select failures from private.app_link_approve_failures where user_id = '00000000-0000-0000-0000-00000000000b') = 10;
  assert (select user_id from public.app_link_codes where code = replace(tests.get('code5'), '-', '')) is null;
  perform tests.ok('10 failed approve/preview per user per 15 min, then rate_limited; failures persist (no rollback)');
end $$;
update private.app_link_approve_failures set window_start = now() - interval '16 minutes';
do $$
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  assert public.link_preview(tests.get('code5')) ->> 'app' = 'matro';
  perform tests.ok('the guess window expires after 15 minutes');
end $$;

-- the 10th and 11th failures racing: the counter row is locked first, so the 11th sees 10
update private.app_link_approve_failures set failures = 9, window_start = now() where user_id = '00000000-0000-0000-0000-00000000000b';
select extensions.dblink_exec('w1', 'begin');
select * from extensions.dblink('w1', $q$select tests.as_user('00000000-0000-0000-0000-00000000000b')::text$q$) as t(x text);
select extensions.dblink_exec('w2', 'begin');
select * from extensions.dblink('w2', $q$select tests.as_user('00000000-0000-0000-0000-00000000000b')::text$q$) as t(x text);
select * from extensions.dblink('w1', $q$select public.link_preview('ZZZZ-ZZZA')::text$q$) as t(r text);
select extensions.dblink_send_query('w2', $q$select public.link_preview('ZZZZ-ZZZB')::text$q$);
select pg_sleep(0.5);
do $$ begin assert extensions.dblink_is_busy('w2') = 1, 'second attempt should wait on the counter row'; end $$;
select extensions.dblink_exec('w1', 'commit');
select * from extensions.dblink_get_result('w2', false) as t(r text) \gset race_
select * from extensions.dblink_get_result('w2', false) as t(r text); -- drain
select extensions.dblink_exec('w2', 'commit');
do $$
begin
  assert (select failures from private.app_link_approve_failures where user_id = '00000000-0000-0000-0000-00000000000b') = 10;
  perform tests.ok('concurrent approve/preview failures share one atomic budget');
end $$;
select :'race_r'::jsonb ->> 'message' = 'rate_limited' as race_refused \gset
\if :race_refused
\else
  do $$ begin raise exception 'the racing 11th attempt was not refused'; end $$;
\endif

-- a wrong-secret claim does not wait behind a held code row
select extensions.dblink_exec('w1', 'begin');
select * from extensions.dblink('w1', format($q$select code from public.app_link_codes where code = %L for update$q$,
                                              replace(tests.get('code5'), '-', ''))) as t(c text);
select extensions.dblink_send_query('w2', format($q$select public.link_claim(%L, 'not-the-secret')::text$q$, tests.get('code5')));
select pg_sleep(0.5);
do $$ begin assert extensions.dblink_is_busy('w2') = 0, 'wrong-secret claim waited on the row lock'; end $$;
select * from extensions.dblink_get_result('w2', false) as t(r text);
do $$
begin
  assert extensions.dblink_error_message('w2') like '%invalid_code%', extensions.dblink_error_message('w2');
  perform tests.ok('link_claim checks the secret before taking the row lock');
end $$;
select * from extensions.dblink_get_result('w2', false) as t(r text); -- drain
select extensions.dblink_exec('w1', 'commit');
select extensions.dblink_disconnect('w1');
select extensions.dblink_disconnect('w2');
update private.app_link_approve_failures set window_start = now() - interval '16 minutes';

-- ------------------------------------------------------------ pull: shapes and legacy scores

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), null);
  assert jsonb_array_length(r -> 'items') = 6, r::text;  -- 550 once
  assert (select i from jsonb_array_elements(r -> 'items') i where i ->> 'tmdb_id' = '1399') - 'updated_at' - 'ratings_at' - 'season_ratings_at'
       = '{"type": "tv", "tmdb_id": 1399, "watched": false, "in_progress": false, "in_watchlist": true,
           "ratings": {"overall": null, "story": null, "acting": null, "ending": null, "enjoyment": null},
           "season_ratings": {"1": {"overall": 4, "story": 4, "acting": null, "ending": null, "enjoyment": null},
                              "2": {"overall": 4.5, "story": null, "acting": null, "ending": null, "enjoyment": null}}}', r::text;
  assert r ->> 'cursor' ~ '^[0-9]+$';
  perform tests.ok('pull: own titles once each, 0 -> null, legacy flat season score read, cursor');
  begin perform public.link_pull(tests.get('tokenA'), 'abc'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
end $$;

-- ------------------------------------------------------------ push_watch

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_watch(tests.get('tokenA'), '[
    {"event_id": "e1", "tmdb_id": 603, "type": "movie", "watched_at": "2026-12-01T20:00:00Z"},
    {"event_id": "e2", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-12-01T21:00:00+01:00"},
    {"event_id": "e3", "tmdb_id": 999, "type": "movie", "watched_at": "2026-12-01T22:00:00Z"},
    {"event_id": "e4", "tmdb_id": 1399, "type": "tv", "season": 0, "episode": 1, "watched_at": "2026-12-01T22:30:00Z"}]');
  assert r = '{"applied": ["e1", "e2", "e4"], "duplicate": [], "unknown": ["e3"]}', r::text;
  perform tests.ok('push_watch: film and episode applied, unknown title unknown, season 0 acknowledged');
end $$;

do $$
declare m public.movies;
begin
  select * into m from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 603;
  assert m.watched and not m.in_progress and m.times_watched = 1 and m.status = 'Completed';
  assert m.watch_dates = '["2026-12-01T20:00:00.000Z"]', m.watch_dates::text;
  assert m.completed_at = '2026-12-01T20:00:00Z';
  perform tests.ok('film row: watched, times_watched+1, watch_dates, completed_at');

  select * into m from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 1399;
  assert m.episode_watch_dates = '{"s1e2": ["2026-12-01T20:00:00.000Z"]}', m.episode_watch_dates::text;
  assert m.episodes_watched = '{"s1e2": true}' and m.in_progress and not m.in_watchlist and not m.watched
     and m.status = 'Watching';
  perform tests.ok('episode row: episode_watch_dates, mirror, in_progress; season 0 not logged');

  assert (select array_agg(type order by type) from public.activity where user_id = '00000000-0000-0000-0000-00000000000a')
       = array['completed', 'started_watching'];
  assert (select details from public.activity where type = 'completed')
       = '{"source": "matro", "mediaType": "movie", "timesWatched": 1}';
  assert (select array_agg(event_id order by event_id) from public.app_link_events) = array['e1', 'e2', 'e4'];
  perform tests.ok('activity rows written; unknown event is not recorded');
end $$;

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_watch(tests.get('tokenA'), '[
    {"event_id": "e1", "tmdb_id": 603, "type": "movie", "watched_at": "2026-12-01T20:00:00Z"},
    {"event_id": "e3", "tmdb_id": 999, "type": "movie", "watched_at": "2026-12-01T22:00:00Z"},
    {"event_id": "e5", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-12-02T08:00:00Z"}]');
  assert r = '{"applied": ["e5"], "duplicate": ["e1"], "unknown": ["e3"]}', r::text;
  perform tests.ok('duplicate skipped, unknown retried, episode rewatch appended');
end $$;

-- a watch that names its title adds it (off the watchlist) and lands; one without a title stays unknown
do $$
declare r jsonb; m public.movies;
begin
  set local role anon;
  r := public.link_push_watch(tests.get('tokenA'), '[
    {"event_id": "n1", "tmdb_id": 4242, "type": "movie", "title": "Added By Matro", "year": 2001, "watched_at": "2026-12-03T20:00:00Z"},
    {"event_id": "n2", "tmdb_id": 4243, "type": "movie", "watched_at": "2026-12-03T21:00:00Z"},
    {"event_id": "n3", "tmdb_id": 4244, "type": "tv", "title": "New Show", "season": 1, "episode": 1, "watched_at": "2026-12-03T22:00:00Z"}]');
  assert r = '{"applied": ["n1", "n3"], "duplicate": [], "unknown": ["n2"]}', r::text;
  reset role;
  select * into m from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 4242;
  assert m.title = 'Added By Matro' and m.release_date = '2001-01-01' and not m.in_watchlist
     and m.watched and m.times_watched = 1 and m.status = 'Completed', row_to_json(m)::text;
  select * into m from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 4244;
  assert m.title = 'New Show' and m.in_progress and not m.in_watchlist and m.status = 'Watching', row_to_json(m)::text;
  assert not exists (select 1 from public.movies where tmdb_id = 4243);
  assert (select count(*) from public.activity where type = 'added' and movie_title in ('Added By Matro', 'New Show')) = 2;
  delete from public.activity where movie_title in ('Added By Matro', 'New Show');
  delete from public.movies where tmdb_id in (4242, 4244);
  delete from public.app_link_events where event_id in ('n1', 'n3');
  perform tests.ok('push_watch with a title adds the missing title and logs the watch; without one it stays unknown');
end $$;

do $$
declare bad text;
begin
  set local role anon;
  foreach bad in array array[
    '[{"event_id": "x1", "tmdb_id": "603", "type": "movie", "watched_at": "2026-12-02T08:00:00Z"}]',
    '[{"event_id": "x2", "tmdb_id": 603.5, "type": "movie", "watched_at": "2026-12-02T08:00:00Z"}]',
    '[{"event_id": "x3", "tmdb_id": 1399, "type": "tv", "season": "1", "episode": 1, "watched_at": "2026-12-02T08:00:00Z"}]',
    '[{"event_id": "x4", "tmdb_id": 1399, "type": "tv", "season": 1000, "episode": 1, "watched_at": "2026-12-02T08:00:00Z"}]',
    '[{"event_id": "x5", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 0, "watched_at": "2026-12-02T08:00:00Z"}]',
    '[{"event_id": "x6", "tmdb_id": 603, "type": "movie", "watched_at": "2026-12-02T08:00:00"}]',
    '[{"event_id": "x7", "tmdb_id": 603, "type": "movie", "watched_at": "2 December 2026"}]',
    '[{"event_id": "x8", "tmdb_id": 1399, "type": "tv", "watched_at": "2026-12-02T08:00:00Z"}]',
    '[{"event_id": "x9", "tmdb_id": 603, "type": "movie", "watched_at": "2026-12-02T08:00:00Z"},
      {"event_id": "x10", "tmdb_id": "abc", "type": "movie", "watched_at": "2026-12-02T08:00:00Z"}]',
    '{"event_id": "x11"}',
    json_build_array(json_build_object('event_id', 'x12', 'tmdb_id', 603, 'type', 'movie',
                                       'watched_at', '2026-12-02T08:00:00Z', 'pad', repeat('p', 300000)))::text]
  loop
    begin perform public.link_push_watch(tests.get('tokenA'), bad::jsonb); raise exception 'no error: %', left(bad, 60);
    exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  end loop;
  perform tests.ok('push_watch: string/fractional ids, string or out-of-range season/episode, no timezone, oversized: invalid_input');
end $$;
do $$
begin
  assert (select times_watched from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 603) = 1;
  assert not exists (select 1 from public.app_link_events where event_id like 'x%');
  perform tests.ok('a rejected batch leaves no trace');
end $$;

-- legacy history survives an append (finding 8); rewatch is not 'completed' (finding 11)
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'), '[
    {"event_id": "e10", "tmdb_id": 100, "type": "movie", "watched_at": "2026-12-01T10:00:00Z"},
    {"event_id": "e11", "tmdb_id": 101, "type": "movie", "watched_at": "2026-12-01T11:00:00Z"}]');
end $$;
do $$
declare m public.movies;
begin
  select * into m from public.movies where tmdb_id = 100;
  assert m.watch_dates = '["2020-05-01T12:00:00.000Z", "2026-12-01T10:00:00.000Z"]', m.watch_dates::text;
  assert m.times_watched = 2 and m.completed_at = '2026-12-01T10:00:00Z';
  select * into m from public.movies where tmdb_id = 101;
  assert m.watch_dates = '["2023-11-14T22:13:20.000Z", "2026-12-01T11:00:00.000Z"]', m.watch_dates::text;
  assert m.times_watched = 2;
  assert (select array_agg(a.type) from public.activity a join public.movies mv on mv.id = a.movie_id
           where mv.tmdb_id in (100, 101)) = array['updated', 'updated'];
  perform tests.ok('film: completed_at-only and epoch-ms history kept; rewatch logs updated, not completed');
end $$;

-- the last episode finishes the show (finding 9)
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e20", "tmdb_id": 1400, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-12-01T12:00:00Z"}]');
end $$;
do $$
declare m public.movies;
begin
  select * into m from public.movies where tmdb_id = 1400;
  assert m.episode_watch_dates = '{"s1e1": ["2023-11-14T22:13:20.000Z"], "s1e2": ["2026-12-01T12:00:00.000Z"],
                                   "s1e3": ["2026-01-01T00:00:00.000Z"]}', m.episode_watch_dates::text;
  assert m.episodes_watched = '{"s1e1": true, "s1e2": true, "s1e3": true}', m.episodes_watched::text;
  assert m.watched and not m.in_progress and not m.in_watchlist and m.status = 'Completed' and m.times_watched = 1;
  assert m.completed_at = '2026-12-01T12:00:00Z';
  assert (select details from public.activity a where a.movie_id = m.id) =
         '{"source": "matro", "season": 1, "episode": 2, "mediaType": "tv", "timesWatched": 1}';
  perform tests.ok('show: last episode marks it watched, completed, times 1; legacy stamps normalised');
end $$;
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'), '[
    {"event_id": "e21", "tmdb_id": 1400, "type": "tv", "season": 1, "episode": 1, "watched_at": "2026-12-02T01:00:00Z"},
    {"event_id": "e22", "tmdb_id": 1400, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-12-02T02:00:00Z"}]');
end $$;
do $$
declare m public.movies;
begin
  select * into m from public.movies where tmdb_id = 1400;
  assert m.times_watched = 1 and m.completed_at = '2026-12-01T12:00:00Z' and m.watched; -- partial rewatch
end $$;
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e23", "tmdb_id": 1400, "type": "tv", "season": 1, "episode": 3, "watched_at": "2026-12-02T03:00:00Z"}]');
end $$;
do $$
declare m public.movies;
begin
  select * into m from public.movies where tmdb_id = 1400;
  assert m.times_watched = 2 and m.completed_at = '2026-12-02T03:00:00Z', format('%s %s', m.times_watched, m.completed_at);
  assert (select array_agg(a.type order by a.created_at, a.type) from public.activity a where a.movie_id = m.id)
       = array['completed', 'updated', 'updated', 'updated'];
  perform tests.ok('show rewatch: second full pass is times 2, re-dated, logged as updated');
end $$;

insert into public.movies (user_id, tmdb_id, type, title, number_of_episodes, season_episode_counts, episode_watch_dates, added_at) values
  ('00000000-0000-0000-0000-00000000000a', 1401, 'tv', 'Out Of Order', 3, '{"1": 3}', '{}', now() - interval '30 days'),
  ('00000000-0000-0000-0000-00000000000a', 1402, 'tv', 'Counted', 2, '{"1": 2}', '{"s1e1": ["2026-11-01T10:00:00.000Z"]}', now() - interval '30 days');
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'), '[
    {"event_id": "e40", "tmdb_id": 1401, "type": "tv", "season": 1, "episode": 3, "watched_at": "2026-12-03T10:00:00Z"},
    {"event_id": "e41", "tmdb_id": 1401, "type": "tv", "season": 1, "episode": 1, "watched_at": "2026-12-01T10:00:00Z"},
    {"event_id": "e42", "tmdb_id": 1401, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-12-02T10:00:00Z"},
    {"event_id": "e50", "tmdb_id": 1402, "type": "tv", "season": 1, "episode": 9, "watched_at": "2026-12-02T10:00:00Z"}]');
end $$;
do $$
begin
  assert (select watched and completed_at = '2026-12-03T10:00:00Z' from public.movies where tmdb_id = 1401),
         (select completed_at::text from public.movies where tmdb_id = 1401);
  assert (select not watched and in_progress from public.movies where tmdb_id = 1402);
end $$;
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e51", "tmdb_id": 1402, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-12-02T11:00:00Z"}]');
end $$;
do $$
begin
  assert (select watched and completed_at = '2026-12-02T11:00:00Z' from public.movies where tmdb_id = 1402);
  perform tests.ok('show finished out of order is dated by its last episode; ticks outside season_episode_counts do not finish it');
end $$;
delete from public.movies where tmdb_id in (1401, 1402);

-- duplicates: the oldest row is the one a link uses (finding 10)
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e30", "tmdb_id": 550, "type": "movie", "watched_at": "2026-12-01T09:00:00Z"}]');
  assert public.link_push_rating(tests.get('tokenA'), 550, 'movie', null, '{"overall": 4}', now()) = '{"status": "applied"}';
end $$;
do $$
begin
  assert (select watched and ratings ->> 'overall' = '4' from public.movies where notes = 'canonical');
  assert (select not watched and ratings = '{}' from public.movies where notes = 'duplicate');
  perform tests.ok('duplicate titles: watch and rating land on the oldest row');
end $$;

-- ------------------------------------------------------------ push_rating (full ratings objects)

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{"overall": 4.5, "story": 4, "acting": 3.5}', now());
  assert r = '{"status": "applied"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{"overall": 2}', now() - interval '2 hours');
  assert r = '{"status": "stale"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 999, 'movie', null, '{"overall": 2}', now());
  assert r = '{"status": "unknown"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 1, '{"overall": 3.7, "story": 5}', now());
  assert r = '{"status": "applied"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 2, '{"overall": 3}', now());
  assert r = '{"status": "applied"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 1399, 'tv', null, '{"overall": 4.2, "story": null, "acting": 0}', now());
  assert r = '{"status": "applied"}', r::text;
  perform tests.ok('push_rating applied / stale (older) / unknown / season / legacy flat season / series title');
end $$;

do $$
declare bad text;
begin
  set local role anon;
  foreach bad in array array[
    'movie||{"overall": 4.55}', 'movie||{"overall": 5.1}', 'movie||{"overall": -0.1}', 'movie||{"story": 4.2}',
    'movie||{"story": "4"}', 'movie||{"plot": 4}', 'movie|1|{"overall": 3}', 'tv|1000|{"overall": 3}',
    'tv||{"overall": 3, "story": 4}', 'movie||null', 'movie||[4]', 'movie||{"overall": 4, "pad": "' || repeat('p', 1100) || '"}']
  loop
    begin
      perform public.link_push_rating(tests.get('tokenA'), case when split_part(bad, '|', 1) = 'tv' then 1399 else 603 end,
                                      split_part(bad, '|', 1), nullif(split_part(bad, '|', 2), '')::int,
                                      split_part(bad, '|', 3)::jsonb, now());
      raise exception 'no error: %', bad;
    exception when others then assert sqlerrm = 'invalid_input', sqlerrm || ' ' || bad; end;
  end loop;
  perform tests.ok('ratings off Mnemo''s scales (overall 0.1, categories 0.5, 0-5), unknown keys, series-title categories: invalid_input');
end $$;

do $$
begin
  assert (select ratings from public.movies where tmdb_id = 603 and user_id = '00000000-0000-0000-0000-00000000000a')
       = '{"overall": 4.5, "story": 4, "acting": 3.5, "ending": 0, "enjoyment": 0}';
  assert (select ratings from public.movies where tmdb_id = 1399)
       = '{"overall": 4.2, "seasons": {"1": {"overall": 3.7, "story": 5, "acting": 0, "ending": 0, "enjoyment": 0},
                                       "2": {"overall": 3, "story": 0, "acting": 0, "ending": 0, "enjoyment": 0}}}';
  assert (select count(*) from public.activity where type = 'rating_changed') = 3; -- 550, 603, 1399 title
  assert (select count(*) from public.activity where type = 'updated' and details ? 'season'
            and movie_id = (select id from public.movies where tmdb_id = 1399) and not details ? 'episode') = 2;
  perform tests.ok('ratings written as Mnemo saves them: whole object replaced, 0 for unrated, series title overall only');
end $$;

do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{"overall": 4.5, "story": 4, "acting": 3.5, "ending": 0}', now())
       = '{"status": "applied"}';
end $$;
do $$
begin
  assert (select count(*) from public.activity where movie_id = (select id from public.movies where tmdb_id = 603
            and user_id = '00000000-0000-0000-0000-00000000000a') and type in ('rating_changed', 'updated')) = 1;
  perform tests.ok('an unchanged ratings object is applied but logs no activity');
end $$;

do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{"overall": 4.5, "story": 4, "acting": 3.5, "ending": 5}', now())
       = '{"status": "applied"}';
  -- same transaction: a future rated_at clamps to now(), which is no newer than the push above
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{}', now() + interval '1 second')
       = '{"status": "stale"}';
end $$;
do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{}', now()) = '{"status": "applied"}';
end $$;
do $$
declare id603 uuid := (select id from public.movies where tmdb_id = 603 and user_id = '00000000-0000-0000-0000-00000000000a');
begin
  assert (select ratings from public.movies where id = id603) = '{"overall": 0, "story": 0, "acting": 0, "ending": 0, "enjoyment": 0}';
  assert (select count(*) from public.activity where movie_id = id603 and type = 'rating_changed') = 1;
  assert (select array_agg(details order by details::text) from public.activity where movie_id = id603 and type = 'updated' and details ? 'source'
            and not details ? 'timesWatched')
       = array['{"mediaType": "movie", "rating": 4.5, "source": "matro"}'::jsonb, '{"mediaType": "movie", "source": "matro"}'::jsonb];
  perform tests.ok('category-only change and clear log updated, never rating_changed');
end $$;

-- edits made in Mnemo (score, season category, clear) beat older Matro ratings (finding 7)
update public.movies set ratings = ratings || '{"overall": 3}'
 where tmdb_id = 603 and user_id = '00000000-0000-0000-0000-00000000000a';
update public.movies set ratings = jsonb_set(ratings, '{seasons,1,acting}', '2') where tmdb_id = 1399;
do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{"overall": 5}', now() - interval '1 minute') = '{"status": "stale"}';
  assert public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 1, '{"overall": 5}', now() - interval '1 minute') = '{"status": "stale"}';
  assert public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 2, '{"overall": 5}', now() - interval '1 hour') = '{"status": "stale"}';
end $$;
update public.movies set ratings = ratings || '{"overall": 0}'
 where tmdb_id = 603 and user_id = '00000000-0000-0000-0000-00000000000a';
do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{"overall": 1}', now() - interval '1 minute') = '{"status": "stale"}';
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, '{"overall": 5}', now() + interval '1 hour') = '{"status": "applied"}';
  perform tests.ok('newer Mnemo score, season category and clear beat older Matro ratings; future rated_at clamps and applies');
end $$;
do $$
declare r jsonb;
begin
  assert (select rated_at <= now() from private.rating_clock rc join public.movies m on m.id = rc.movie_id
           where m.tmdb_id = 603 and m.user_id = '00000000-0000-0000-0000-00000000000a' and rc.season is null);
  assert (select count(*) from private.rating_clock rc join public.movies m on m.id = rc.movie_id where m.tmdb_id = 1399) = 3;
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), null);
  assert (select i -> 'ratings' from jsonb_array_elements(r -> 'items') i where i ->> 'tmdb_id' = '1399')
       = '{"overall": 4.2, "story": null, "acting": null, "ending": null, "enjoyment": null}', r::text;
  assert (select i -> 'season_ratings' from jsonb_array_elements(r -> 'items') i where i ->> 'tmdb_id' = '1399')
       = '{"1": {"overall": 3.7, "story": 5, "acting": 2, "ending": null, "enjoyment": null},
           "2": {"overall": 3, "story": null, "acting": null, "ending": null, "enjoyment": null}}', r::text;
  perform tests.ok('pull returns whole ratings objects for the title and every rated season');
end $$;

do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 2, '{}', now()) = '{"status": "applied"}';
end $$;
do $$
declare r jsonb; i jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), null);
  i := (select x from jsonb_array_elements(r -> 'items') x where x ->> 'tmdb_id' = '1399');
  assert not (i -> 'season_ratings' ? '2'), i::text;
  assert (select array_agg(k order by k) from jsonb_object_keys(i -> 'season_ratings_at') k) = array['1', '2'], i::text;
  assert (i ->> 'ratings_at')::timestamptz <= now() and (i -> 'season_ratings_at' ->> '2')::timestamptz between now() - interval '5 seconds' and now(), i::text;
  assert (select x -> 'ratings_at' from jsonb_array_elements(r -> 'items') x where x ->> 'tmdb_id' = '101') = 'null';
  perform tests.ok('pull carries ratings_at and season_ratings_at, including clocks of cleared scores');
end $$;

update private.rating_clock set rated_at = now() + interval '1 hour'
 where season is null and movie_id = (select id from public.movies where tmdb_id = 603 and user_id = '00000000-0000-0000-0000-00000000000a');
do $$
begin
  perform pg_sleep(0.3);
  update public.movies set ratings = ratings || '{"overall": 2}'
   where tmdb_id = 603 and user_id = '00000000-0000-0000-0000-00000000000a';
  update public.movies set ratings = jsonb_set(ratings, '{seasons,1,story}', '1') where tmdb_id = 1399;
  assert (select rated_at from private.rating_clock rc join public.movies m on m.id = rc.movie_id
           where m.tmdb_id = 603 and m.user_id = '00000000-0000-0000-0000-00000000000a' and rc.season is null) > now() + interval '59 minutes';
  assert (select rated_at from private.rating_clock rc join public.movies m on m.id = rc.movie_id
           where m.tmdb_id = 1399 and rc.season = 1) >= now() + interval '0.3 seconds';
  perform tests.ok('a Mnemo edit stamps the clock at the write (not at transaction start) and never moves it back');
end $$;

-- ------------------------------------------------------------ set_library

do $$
begin
  set local role anon;
  assert public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 603, "type": "movie"}, {"tmdb_id": 1399, "type": "tv"}, {"tmdb_id": 603, "type": "movie"}]')
       = '{"count": 2}';
  assert public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 11, "type": "movie"}]') = '{"count": 1}';
  assert public.link_set_library(tests.get('tokenB'), '[{"tmdb_id": 603, "type": "movie"}]') = '{"count": 1}';
  begin perform public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 0, "type": "movie"}]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": "11", "type": "movie"}]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
end $$;
do $$
begin
  assert (select array_agg(tmdb_id) from public.app_link_library l join public.app_links a on a.id = l.link_id
           where a.user_id = '00000000-0000-0000-0000-00000000000a') = array[11];
  perform tests.ok('set_library replaces the set, dedupes, validates number ids');
end $$;
do $$
begin
  set local role anon;
  assert public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 11, "type": "movie", "minutes": 120}, {"tmdb_id": 1399, "type": "tv", "minutes": 44}, {"tmdb_id": 1399, "type": "tv", "minutes": 58}, {"tmdb_id": 12, "type": "tv", "minutes": null}, {"tmdb_id": 13, "type": "tv"}]')
       = '{"count": 4}';
  begin perform public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 11, "type": "movie", "minutes": 0}]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 11, "type": "movie", "minutes": 1441}]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 11, "type": "movie", "minutes": 45.5}]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 11, "type": "movie", "minutes": "45"}]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
end $$;
do $$
begin
  assert (select jsonb_object_agg(l.type || ':' || l.tmdb_id, l.minutes) from public.app_link_library l join public.app_links a on a.id = l.link_id
           where a.user_id = '00000000-0000-0000-0000-00000000000a')
       = '{"movie:11": 120, "tv:1399": 58, "tv:12": null, "tv:13": null}', 'minutes stored';
  perform tests.ok('set_library keeps minutes, longest per title, validates 1-1440 integers');
  set local role anon;
  assert public.link_set_library(tests.get('tokenA'), '[{"tmdb_id": 11, "type": "movie"}]') = '{"count": 1}';
end $$;

-- ------------------------------------------------------------ pull cursor (finding 3)

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), null);
  perform tests.put('cursor1', r ->> 'cursor');
end $$;
update public.movies set notes = 'metadata only', updated_at = now() + interval '1 day'
 where tmdb_id = 603 and user_id = '00000000-0000-0000-0000-00000000000a';
do $$
begin
  set local role anon;
  assert public.link_pull(tests.get('tokenA'), tests.get('cursor1')) -> 'items' = '[]';
  perform tests.ok('edits to fields the link does not read (or to updated_at) do not move the cursor');
end $$;
update public.movies set in_watchlist = false where tmdb_id = 101;
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), tests.get('cursor1'));
  assert jsonb_array_length(r -> 'items') = 1 and r -> 'items' -> 0 ->> 'tmdb_id' = '101', r::text;
  perform tests.ok('a Mnemo edit to a synced field shows up after the cursor');
end $$;

-- An edit still open while a pull runs must come back on the next pull.
-- over the container's own address: dblink needs a password-checked connection
select extensions.dblink_connect('w', format('host=%s dbname=postgres user=postgres password=test', :'linkhost'));
select extensions.dblink_exec('w', 'begin');
select extensions.dblink_exec('w', $q$update public.movies set in_watchlist = false where tmdb_id = 100$q$);
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), tests.get('cursor1'));
  assert not (r -> 'items' @> '[{"tmdb_id": 100}]'), r::text;
  perform tests.put('cursor2', r ->> 'cursor');
end $$;
select extensions.dblink_exec('w', 'commit');
select extensions.dblink_disconnect('w');
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), tests.get('cursor2'));
  assert r -> 'items' @> '[{"tmdb_id": 100, "in_watchlist": false}]', r::text;
  perform tests.ok('an edit uncommitted during a pull is returned by the next pull (commit-safe cursor)');
  perform tests.put('cursor3', r ->> 'cursor');
  begin perform public.link_pull(tests.get('tokenA'), '99999999999999999999'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_pull(tests.get('tokenA'), (pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000)::text);
    raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  perform tests.ok('a cursor beyond 2^64 or from the future is invalid_input');
end $$;

delete from public.movies where notes = 'canonical';
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), tests.get('cursor3'));
  assert r -> 'items' @> '[{"tmdb_id": 550, "watched": false}]', r::text;
  perform tests.ok('deleting the oldest duplicate re-sends the title from the next-oldest row');
end $$;

-- ------------------------------------------------------------ isolation

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_watch(tests.get('tokenB'), '[{"event_id": "e1", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 1, "watched_at": "2026-12-01T20:00:00Z"}]');
  assert r = '{"applied": [], "duplicate": [], "unknown": ["e1"]}', r::text; -- A's e1 is not B's duplicate
  assert public.link_push_rating(tests.get('tokenB'), 1399, 'tv', null, '{"overall": 1}', now()) = '{"status": "unknown"}';
  r := public.link_pull(tests.get('tokenB'), null);
  assert jsonb_array_length(r -> 'items') = 1 and r -> 'items' -> 0 ->> 'tmdb_id' = '603', r::text;
  assert r -> 'items' -> 0 -> 'ratings' -> 'overall' = 'null' and r -> 'items' -> 0 -> 'watched' = 'false', r::text;
end $$;
do $$
begin
  assert (select times_watched = 0 and ratings = '{}' from public.movies where user_id = '00000000-0000-0000-0000-00000000000b');
  assert not (select episode_watch_dates from public.movies where tmdb_id = 1399) ? 's1e1';
  perform tests.ok('token of B cannot read or touch A''s rows (and vice versa)');
end $$;

-- ------------------------------------------------------------ table access

do $$
begin
  set local role anon;
  begin perform 1 from public.app_links; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.app_link_codes; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.app_link_library; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.app_link_events; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from private.rating_clock; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform private.app_link_for_token(tests.get('tokenA'), null); raise exception 'no error';
  exception when insufficient_privilege then null; end;
  perform tests.ok('anon cannot select any link table or call private helpers');
end $$;

do $$
declare n int;
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  assert (select count(*) from public.app_links) = 1;
  assert (select count(*) from public.app_link_library) = 1;
  begin perform 1 from public.app_link_codes; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.app_link_events; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin update public.app_links set label = 'x'; raise exception 'no error'; exception when insufficient_privilege then null; end;
  update public.app_links set revoked_at = now() where user_id = '00000000-0000-0000-0000-00000000000b';
  get diagnostics n = row_count;
  assert n = 0;
  begin perform public.link_start('matro', null, 'https://x.example.com'); raise exception 'no error';
  exception when insufficient_privilege then null; end;
  perform tests.ok('owner sees only own link/library rows, can touch only revoked_at, codes/events hidden');
end $$;

-- ------------------------------------------------------------ movie_save (round 3: 1, 2)

-- Matro adds a season 3 score and an episode watch while the title page is open
do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 3, '{"overall": 4}', now()) = '{"status": "applied"}';
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e60", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 7, "watched_at": "2026-12-02T12:00:00Z"}]');
end $$;
do $$
declare id1399 uuid := (select id from public.movies where tmdb_id = 1399);
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  assert public.movie_save(id1399, '{"notes": "seen it"}', '{
    "ratings": {"seasons": {"1": {"story": 3}}},
    "episodes": {"s1e5": {"add": ["2026-12-02T10:00:00+01:00"]}}}', '11111111-1111-1111-1111-111111111111') ->> 'duplicate' = 'false';
  -- the same save retried (lost response): nothing happens twice
  assert public.movie_save(id1399, '{"notes": "seen it"}', '{
    "ratings": {"seasons": {"1": {"story": 3}}},
    "episodes": {"s1e5": {"add": ["2026-12-02T10:00:00+01:00"]}}}', '11111111-1111-1111-1111-111111111111') ->> 'duplicate' = 'true';
end $$;
do $$
declare m public.movies;
begin
  select * into m from public.movies where tmdb_id = 1399;
  assert m.notes = 'seen it';
  assert m.ratings -> 'seasons' -> '1' ->> 'story' = '3' and m.ratings -> 'seasons' -> '1' ->> 'overall' = '3.7', m.ratings::text;
  assert m.ratings -> 'seasons' -> '3' ->> 'overall' = '4', m.ratings::text;
  assert m.episode_watch_dates -> 's1e5' = '["2026-12-02T09:00:00.000Z"]' and m.episode_watch_dates ? 's1e7', m.episode_watch_dates::text;
  assert m.episodes_watched ? 's1e5' and m.episodes_watched ? 's1e7';
  perform tests.ok('movie_save: one transaction, one season field and one stamp merged, new stamp in canonical ISO, retry is a no-op');
end $$;

-- Matro logs the same episode again; the page removes only the stamp it knew
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e61", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 5, "watched_at": "2026-12-02T11:00:00Z"}]');
end $$;
do $$
declare id1399 uuid := (select id from public.movies where tmdb_id = 1399);
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  perform public.movie_save(id1399, '{}', '{"episodes": {"s1e5": {"remove": ["2026-12-02T09:00:00.000Z"]}},
                                            "ratings": {"set": {"overall": null}}}', gen_random_uuid());
end $$;
do $$
declare m public.movies;
begin
  select * into m from public.movies where tmdb_id = 1399;
  assert m.episode_watch_dates -> 's1e5' = '["2026-12-02T11:00:00.000Z"]', m.episode_watch_dates::text;
  assert not (m.ratings ? 'overall') and m.ratings -> 'seasons' ? '3';
  perform tests.ok('episode stamps merge one by one: removing the page''s stamp keeps Matro''s');
end $$;

-- a first watch is recorded once, whatever order the fields and the log are applied in
update public.movies set watched = false, in_watchlist = true, times_watched = 0, completed_at = null, watch_dates = '[]'
 where user_id = '00000000-0000-0000-0000-00000000000b';
do $$
declare idb uuid := (select id from public.movies where user_id = '00000000-0000-0000-0000-00000000000b');
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  perform public.movie_save(idb, '{"watched": true, "in_watchlist": false, "times_watched": 1, "status": "Completed",
                                   "completed_at": "2026-12-02T09:00:00.000Z"}',
                            '{"watch_dates": {"add": ["2026-12-02T09:00:00.000Z"]}}', gen_random_uuid());
end $$;
do $$
begin
  assert (select watch_dates = '["2026-12-02T09:00:00.000Z"]' and completed_at = '2026-12-02T09:00:00Z' and watched
            from public.movies where user_id = '00000000-0000-0000-0000-00000000000b'),
         (select watch_dates::text from public.movies where user_id = '00000000-0000-0000-0000-00000000000b');
end $$;
update public.movies set watched = true, times_watched = 1, completed_at = '2019-01-01T00:00:00Z', watch_dates = '[]'
 where user_id = '00000000-0000-0000-0000-00000000000b';
do $$
declare idb uuid := (select id from public.movies where user_id = '00000000-0000-0000-0000-00000000000b');
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  perform public.movie_save(idb, '{"times_watched": 2, "completed_at": "2026-12-02T09:00:00.000Z"}',
                            '{"watch_dates": {"add": ["2026-12-02T09:00:00.000Z", "2026-12-02T10:00:00.000Z"]}}', gen_random_uuid());
  perform public.movie_save(idb, '{}', '{"watch_dates": {"remove": ["2026-12-02T11:00:00+01:00"]}}', gen_random_uuid());
end $$;
do $$
begin
  assert (select watch_dates = '["2019-01-01T00:00:00.000Z", "2026-12-02T09:00:00.000Z"]' and completed_at = '2026-12-02T09:00:00Z'
            from public.movies where user_id = '00000000-0000-0000-0000-00000000000b'),
         (select watch_dates::text || completed_at from public.movies where user_id = '00000000-0000-0000-0000-00000000000b');
  perform tests.ok('film log: a first watch is stored once; a completed_at-only date is kept; completed_at follows the merged log');
end $$;

-- a series: totals, finish and the mirror come from the merged log (round 3: 2, 5)
insert into public.movies (user_id, tmdb_id, type, title, number_of_episodes, episode_watch_dates, episodes_watched, added_at) values
  ('00000000-0000-0000-0000-00000000000a', 1410, 'tv', 'Two Parter', 2, '{"s1e1": ["2026-11-01T10:00:00.000Z"]}', '{}', now() - interval '30 days'),
  ('00000000-0000-0000-0000-00000000000a', 1411, 'tv', 'Legacy Keys', 3,
   '{"s01e01": ["2026-11-01T10:00:00.000Z"], "s1e1": ["2026-11-02T10:00:00.000Z"]}', '{}', now() - interval '30 days');
do $$
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  perform public.movie_save((select id from public.movies where tmdb_id = 1410), '{}',
                            '{"episodes": {"s1e2": {"add": ["2026-11-03T10:00:00.000Z"]}}}', gen_random_uuid());
  begin
    perform public.movie_save((select id from public.movies where tmdb_id = 1410), '{}',
                              '{"episodes": {"s01e02": {"add": ["2026-11-03T10:00:00.000Z"]}}}', gen_random_uuid());
    raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
end $$;
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e70", "tmdb_id": 1411, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-11-04T10:00:00Z"}]');
end $$;
do $$
begin
  assert (select watched and status = 'Completed' and times_watched = 1 and completed_at = '2026-11-03T10:00:00Z'
             and episodes_watched = '{"s1e1": true, "s1e2": true}'
            from public.movies where tmdb_id = 1410),
         (select row_to_json(m)::text from public.movies m where tmdb_id = 1410);
  assert (select not watched from public.movies where tmdb_id = 1411); -- s01e01 + s1e1 are one episode: 2 of 3
  perform tests.ok('series: finish, total and mirror derived from the merged log; s01e01/s1e1 count once; only sNeM keys written');
end $$;
delete from public.movies where tmdb_id in (1410, 1411);

do $$
declare
  ida uuid := (select id from public.movies where tmdb_id = 1399);
  idb uuid := (select id from public.movies where user_id = '00000000-0000-0000-0000-00000000000b');
  bad text;
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  foreach bad in array array[
    '{"ratings": {"set": {"plot": 3}}}', '{"ratings": {"set": {"overall": 6}}}', '{"ratings": {"seasons": {"x": {"overall": 3}}}}',
    '{"episodes": {"e1": {"add": ["2026-12-02T10:00:00Z"]}}}', '{"episodes": {"s1e1": {"add": ["now"]}}}',
    '{"episodes": {"s1e1": ["2026-12-02T10:00:00Z"]}}', '{"episodes_watched": {"s1e1": false}}',
    '{"watch_dates": {"add": ["2026-13-45T10:00:00Z"]}}', '{"notes": {}}', '[]']
  loop
    begin perform public.movie_save(ida, '{}', bad::jsonb, gen_random_uuid()); raise exception 'no error: %', bad;
    exception when others then assert sqlerrm = 'invalid_input', sqlerrm || ' ' || bad; end;
  end loop;
  foreach bad in array array['{"user_id": "00000000-0000-0000-0000-00000000000b"}', '{"id": "x"}', '{"times_watched": "lots"}',
                             '{"undated_watches": -1}']
  loop
    begin perform public.movie_save(ida, bad::jsonb, '{}', gen_random_uuid()); raise exception 'no error: %', bad;
    exception when others then assert sqlerrm = 'invalid_input', sqlerrm || ' ' || bad; end;
  end loop;
  begin perform public.movie_save(idb, '{"notes": "mine now"}', '{}', gen_random_uuid()); raise exception 'no error';
  exception when others then assert sqlerrm = 'not_found', sqlerrm; end;
  reset role;
  set local role anon;
  begin perform public.movie_save(ida, '{}', '{}', gen_random_uuid()); raise exception 'no error';
  exception when insufficient_privilege then null; end;
  perform tests.ok('movie_save validates fields and ops, acts only on the caller''s own rows, and is not open to anon');
end $$;

-- ------------------------------------------------------------ movie_save (round 4)

-- save ids are scoped to the movie: A's id neither blocks nor reveals anything to B
do $$
declare idb uuid := (select id from public.movies where user_id = '00000000-0000-0000-0000-00000000000b');
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  assert public.movie_save(idb, '{"notes": "b note"}', '{}', '11111111-1111-1111-1111-111111111111') ->> 'duplicate' = 'false';
  assert (select notes from public.movies where id = idb) = 'b note';
  -- an empty save applies nothing and leaves no id behind
  assert public.movie_save(idb, '{}', '{}', '22222222-2222-2222-2222-222222222222') = '{"ok": true, "duplicate": false}';
end $$;
do $$
begin
  assert not exists (select 1 from private.movie_saves where save_id = '22222222-2222-2222-2222-222222222222');
  assert (select count(*) from private.movie_saves where save_id = '11111111-1111-1111-1111-111111111111') = 2;
  assert exists (select 1 from pg_indexes where schemaname = 'private' and indexname = 'movie_saves_created_at_idx');
  -- 20261203120000_movie_saves_retention: save ids are kept 30 days, everything else 1 day
  insert into private.movie_saves (movie_id, save_id, created_at)
  select m.id, s.id, now() - s.age from public.movies m, (values
    ('33333333-3333-3333-3333-333333333333'::uuid, interval '31 days'),
    ('44444444-4444-4444-4444-444444444444'::uuid, interval '29 days'),
    ('55555555-5555-5555-5555-555555555555'::uuid, interval '2 days')) s(id, age)
   where m.tmdb_id = 603 and m.user_id = '00000000-0000-0000-0000-00000000000a';
  insert into private.app_link_budget (key, window_start, n) values ('test:old', now() - interval '2 days', 1);
  perform private.app_link_sweep(10);
  assert not exists (select 1 from private.movie_saves where save_id = '33333333-3333-3333-3333-333333333333');
  assert exists (select 1 from private.movie_saves where save_id = '44444444-4444-4444-4444-444444444444');
  assert exists (select 1 from private.movie_saves where save_id = '55555555-5555-5555-5555-555555555555');
  assert not exists (select 1 from private.app_link_budget where key = 'test:old');
  delete from private.movie_saves where save_id in ('44444444-4444-4444-4444-444444444444', '55555555-5555-5555-5555-555555555555');
  perform tests.ok('movie_saves: ids scoped per movie, empty saves not recorded, created_at indexed, kept 30 days (31 swept, 29 kept); other tables still 1 day');
end $$;

-- removing stamps is one pass: n removes of an instant drop its first n entries, whatever spelling
do $$
declare v jsonb := '["2026-01-01T00:00:00.000Z", "2026-01-01T01:00:00+01:00", "2026-02-01T00:00:00.000Z"]';
begin
  assert jsonb_array_length(private.app_link_stamp_ops(v, '{"remove": ["2026-01-01T00:00:00Z"]}')) = 2;
  assert private.app_link_stamp_ops(v, '{"remove": ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"]}')
         = '["2026-02-01T00:00:00.000Z"]';
  assert private.app_link_stamp_ops(v, '{"remove": ["2026-03-01T00:00:00Z"], "add": ["2026-01-15T00:00:00Z"]}') ->> 2
         = '2026-01-15T00:00:00.000Z';
  perform tests.ok('stamp ops: single-pass removal by instant, counting repeats; adds in canonical ISO');
end $$;

-- a film: Matro logs a watch while the page is open; the page's stale total must not undercount
insert into public.movies (user_id, tmdb_id, type, title, watched, in_watchlist, status, times_watched, watch_dates, added_at) values
  ('00000000-0000-0000-0000-00000000000a', 1420, 'movie', 'Film Merge', true, false, 'Completed', 1,
   '["2026-11-01T10:00:00.000Z"]', now() - interval '30 days');
do $$
begin
  set local role anon;
  perform public.link_push_watch(tests.get('tokenA'),
    '[{"event_id": "e90", "tmdb_id": 1420, "type": "movie", "watched_at": "2026-11-05T10:00:00Z"}]');
end $$;
do $$
declare id1420 uuid := (select id from public.movies where tmdb_id = 1420);
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  -- the page still thinks 1 watch: the stepper goes to 2, one stamp added
  perform public.movie_save(id1420, '{"times_watched": 2, "completed_at": "2026-12-01T10:00:00.000Z"}',
                            '{"watch_dates": {"add": ["2026-12-01T10:00:00.000Z"]}}', gen_random_uuid());
  assert (select times_watched = 3 and jsonb_array_length(watch_dates) = 3 from public.movies where id = id1420),
         (select times_watched || ' ' || watch_dates::text from public.movies where id = id1420);
  -- an undated watch, sent with a stale total: the total follows the log + undated
  perform public.movie_save(id1420, '{"times_watched": 3, "undated_watches": 1}', '{}', gen_random_uuid());
  assert (select times_watched from public.movies where id = id1420) = 4;
  -- a stamp removed without touching undated: the stored undated (4 - 3 = 1) survives
  perform public.movie_save(id1420, '{"times_watched": 1}', '{"watch_dates": {"remove": ["2026-12-01T10:00:00.000Z"]}}', gen_random_uuid());
  assert (select times_watched = 3 and completed_at = '2026-11-05T10:00:00Z' from public.movies where id = id1420),
         (select times_watched || ' ' || completed_at from public.movies where id = id1420);
  perform tests.ok('film: times_watched = merged stamps + undated, whatever total the page sent');
end $$;

-- a series: undated alone re-derives the total; a rewatch pass re-dates the finish
insert into public.movies (user_id, tmdb_id, type, title, number_of_episodes, watched, in_watchlist, status, times_watched,
                           completed_at, episode_watch_dates, episodes_watched, added_at) values
  ('00000000-0000-0000-0000-00000000000a', 1421, 'tv', 'Rewatch Show', 2, true, false, 'Completed', 2, '2026-01-02T10:00:00Z',
   '{"s1e1": ["2026-01-01T10:00:00.000Z"], "s1e2": ["2026-01-02T10:00:00.000Z"]}', '{"s1e1": true, "s1e2": true}',
   now() - interval '30 days');
do $$
declare id1421 uuid := (select id from public.movies where tmdb_id = 1421);
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  perform public.movie_save(id1421, '{"undated_watches": 2}', '{}', gen_random_uuid());
  assert (select times_watched = 3 and completed_at = '2026-01-02T10:00:00Z' from public.movies where id = id1421),
         (select times_watched || ' ' || completed_at from public.movies where id = id1421);
  perform public.movie_save(id1421, '{}', '{"episodes": {"s1e1": {"add": ["2026-12-01T10:00:00.000Z"]},
                                                         "s1e2": {"add": ["2026-12-02T10:00:00.000Z"]}}}', gen_random_uuid());
  assert (select times_watched = 4 and completed_at = '2026-12-02T10:00:00Z' from public.movies where id = id1421),
         (select times_watched || ' ' || completed_at from public.movies where id = id1421);
  perform tests.ok('series: undated alone re-derives the total; a completed rewatch pass moves completed_at');
end $$;

-- a pass that only dates an undated watch (total unchanged) keeps the finish date
update public.movies set times_watched = 5, episode_watch_dates = '{"s1e1": ["2026-01-01T10:00:00.000Z"], "s1e2": ["2026-01-02T10:00:00.000Z"]}',
                         completed_at = '2026-01-02T10:00:00Z' where tmdb_id = 1421;
do $$
declare id1421 uuid := (select id from public.movies where tmdb_id = 1421);
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  perform public.movie_save(id1421, '{"undated_watches": 3}', '{"episodes": {"s1e1": {"add": ["2026-12-03T10:00:00.000Z"]},
                                                                           "s1e2": {"add": ["2026-12-03T11:00:00.000Z"]}}}', gen_random_uuid());
  assert (select times_watched = 5 and completed_at = '2026-01-02T10:00:00Z' from public.movies where id = id1421),
         (select times_watched || ' ' || completed_at from public.movies where id = id1421);
  perform tests.ok('series: a pass that absorbs an undated watch keeps completed_at');
end $$;

-- ... a null one included: no finish date is made up for a watch that had none
update public.movies set completed_at = null where tmdb_id = 1421;
do $$
declare id1421 uuid := (select id from public.movies where tmdb_id = 1421);
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  perform public.movie_save(id1421, '{"undated_watches": 2}', '{"episodes": {"s1e1": {"add": ["2026-12-03T12:00:00.000Z"]},
                                                                           "s1e2": {"add": ["2026-12-03T13:00:00.000Z"]}}}', gen_random_uuid());
  assert (select times_watched = 5 and completed_at is null from public.movies where id = id1421),
         (select times_watched || ' ' || coalesce(completed_at::text, 'null') from public.movies where id = id1421);
  perform tests.ok('series: an absorbing pass does not backfill a null completed_at');
end $$;

-- bounds: op counts, and added stamps between 1900 and tomorrow (removes may name any instant)
do $$
declare
  id1420 uuid := (select id from public.movies where tmdb_id = 1420);
  bad jsonb;
  bads jsonb[] := array[
    '{"watch_dates": {"add": ["1899-12-31T00:00:00Z"]}}', '{"watch_dates": {"add": ["2026-01-01 BC"]}}',
    '{"watch_dates": {"add": ["12026-01-01T00:00:00Z"]}}',
    jsonb_build_object('watch_dates', jsonb_build_object('add', jsonb_build_array(private.app_link_iso(now() + interval '2 days')))),
    jsonb_build_object('watch_dates', jsonb_build_object('remove', (select jsonb_agg('2026-01-01T00:00:00Z'::text) from generate_series(1, 501)))),
    jsonb_build_object('episodes', jsonb_build_object('s1e1', jsonb_build_object('add',
      (select jsonb_agg('2026-01-01T00:00:00Z'::text) from generate_series(1, 501))))),
    jsonb_build_object('episodes_watched', (select jsonb_object_agg('s1e' || g, true) from generate_series(1, 1001) g)),
    jsonb_build_object('episodes', (select jsonb_object_agg('s1e' || g, '{}'::jsonb) from generate_series(1, 1001) g))];
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  foreach bad in array bads
  loop
    begin perform public.movie_save(id1420, '{}', bad, gen_random_uuid()); raise exception 'no error: %', left(bad::text, 80);
    exception when others then assert sqlerrm = 'invalid_input', sqlerrm || ' ' || left(bad::text, 80); end;
  end loop;
  perform public.movie_save(id1420, '{}', '{"watch_dates": {"remove": ["1800-01-01T00:00:00Z"]}}', gen_random_uuid());
  perform tests.ok('movie_save bounds op counts and added stamp dates');
end $$;

do $$
declare ids uuid[] := array(select id from public.movies where tmdb_id in (1420, 1421));
begin
  assert (select count(*) from private.movie_saves where movie_id = any (ids)) > 0;
  delete from public.movies where id = any (ids);
  assert (select count(*) from private.movie_saves where movie_id = any (ids)) = 0;
  perform tests.ok('a deleted title takes its save ids with it');
end $$;

-- round 3: 4 - a push that only moves the rating clock still shows up in the next pull
do $$
declare r jsonb;
begin
  set local role anon;
  perform tests.put('cursor4', public.link_pull(tests.get('tokenA'), null) ->> 'cursor');
end $$;
do $$
declare r jsonb;
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 3, '{"overall": 4}', now()) = '{"status": "applied"}';
  r := public.link_pull(tests.get('tokenA'), tests.get('cursor4'));
  assert r -> 'items' @> '[{"tmdb_id": 1399}]', r::text;
  perform tests.ok('a same-score push moves the clock and marks the title changed');
end $$;

-- round 3: 6 - the canonical row is chosen and locked in one step; if it vanishes, the next one is used
insert into public.movies (user_id, tmdb_id, type, title, notes, added_at) values
  ('00000000-0000-0000-0000-00000000000a', 560, 'movie', 'Twice', 'c560', now() - interval '20 days'),
  ('00000000-0000-0000-0000-00000000000a', 560, 'movie', 'Twice', 'd560', now() - interval '10 days');
select extensions.dblink_connect('w1', format('host=%s dbname=postgres user=postgres password=test', :'linkhost'));
select extensions.dblink_connect('w2', format('host=%s dbname=postgres user=postgres password=test', :'linkhost'));
select extensions.dblink_exec('w1', 'begin');
select extensions.dblink_exec('w1', $q$delete from public.movies where notes = 'c560'$q$);
select extensions.dblink_send_query('w2', format(
  $q$select public.link_push_watch(%L, '[{"event_id": "e80", "tmdb_id": 560, "type": "movie", "watched_at": "2026-12-02T10:00:00Z"}]')::text$q$,
  tests.get('tokenA')));
select pg_sleep(0.5);
do $$ begin assert extensions.dblink_is_busy('w2') = 1, 'push should wait on the canonical row'; end $$;
select extensions.dblink_exec('w1', 'commit');
select * from extensions.dblink_get_result('w2', false) as t(r text) \gset push560_
select * from extensions.dblink_get_result('w2', false) as t(r text); -- drain
select extensions.dblink_disconnect('w1');
select extensions.dblink_disconnect('w2');
select :'push560_r'::jsonb -> 'applied' = '["e80"]' as push560_ok \gset
\if :push560_ok
\else
  do $$ begin raise exception 'push to a vanished canonical row did not move on to the next row'; end $$;
\endif
do $$
begin
  assert (select watched from public.movies where notes = 'd560');
  perform tests.ok('push locks the canonical row in one step and retries when it vanished meanwhile');
end $$;
delete from public.movies where tmdb_id = 560;

-- round 3: 7 - stamps Mnemo's reader (Date.parse) keeps are exactly the ones SQL keeps
do $$
declare c record;
begin
  for c in select * from (values
    ('2026-12-01T10:00:00.000Z', true), ('2026-12-01T10:00:00Z', true), ('2026-12-01T10:00:00+01:00', true),
    ('2026-12-01T10:00:00.123456+00:00', true), ('2026-12-01T10:00:00', true), ('2026-12-01 10:00:00+00', true),
    ('2026-12-01 10:00:00+00:00', true), ('2026-12-01', true), ('Tue, 01 Dec 2026 10:00:00 GMT', true),
    ('December 1, 2026', true), ('12/01/2026', true), ('2026', true), ('2026-02-30', true),
    ('now', false), ('today', false), ('epoch', false), ('infinity', false), ('', false), ('garbage', false),
    ('2026-13-45T10:00:00Z', false), ('1700000000000', false), ('2026-12-01T25:00:00Z', false)) t(s, keep)
  loop
    assert (private.app_link_try_ts(c.s) is not null) = c.keep, format('%L: expected keep=%s', c.s, c.keep);
  end loop;
  assert private.app_link_try_ts('2026-02-30') = '2026-03-02T00:00:00Z' and private.app_link_try_ts('2026') = '2026-01-01T00:00:00Z';
  perform tests.ok('legacy stamp parity with lib/dateParity.test.ts (same cases, same keep/drop)');
end $$;

-- ------------------------------------------------------------ scopes, revoke

insert into public.app_links (user_id, app, token_hash, scopes)
values ('00000000-0000-0000-0000-00000000000a', 'mcp',
        encode(sha256(convert_to(repeat('m', 43), 'UTF8')), 'hex'), array['read']);
do $$
begin
  set local role anon;
  assert jsonb_array_length(public.link_pull(repeat('m', 43), null) -> 'items') = 6;
  begin perform public.link_push_watch(repeat('m', 43), '[]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'scope_denied', sqlerrm; end;
  begin perform public.link_set_library(repeat('m', 43), '[]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'scope_denied', sqlerrm; end;
  perform tests.ok('read-only link can pull but not write');
end $$;

-- revoke is final and server-dated (finding 6)
do $$
declare n int;
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  update public.app_links set revoked_at = '2000-01-01' where app = 'mcp';
  get diagnostics n = row_count;
  assert n = 1;
end $$;
do $$
begin
  assert (select revoked_at > now() - interval '1 minute' from public.app_links where app = 'mcp');
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  begin update public.app_links set revoked_at = null where app = 'mcp'; raise exception 'no error';
  exception when others then assert sqlerrm = 'link_revoked', sqlerrm; end;
  begin update public.app_links set revoked_at = now() + interval '1 day' where app = 'mcp'; raise exception 'no error';
  exception when others then assert sqlerrm = 'link_revoked', sqlerrm; end;
  perform tests.ok('owner revoke is dated by the server and cannot be undone or re-dated');
end $$;

do $$
begin
  set local role anon;
  assert public.link_revoke(tests.get('tokenA')) = '{"ok": true}';
  begin perform public.link_pull(tests.get('tokenA'), null); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_link', sqlerrm; end;
  begin perform public.link_revoke(tests.get('tokenA')); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_link', sqlerrm; end;
  begin perform public.link_pull('not-a-token', null); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_link', sqlerrm; end;
  begin perform public.link_pull(repeat('x', 43), null); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_link', sqlerrm; end;
  perform tests.ok('revoked, garbage or unknown token is invalid_link');
end $$;

do $$
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  assert (select count(*) from public.app_link_library) = 0;
  perform tests.ok('library of a revoked link is hidden from its owner');
end $$;

do $$
declare n int;
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  update public.app_links set revoked_at = now() where revoked_at is null;
  get diagnostics n = row_count;
  assert n = 1;
end $$;
do $$
begin
  set local role anon;
  begin perform public.link_pull(tests.get('tokenB'), null); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_link', sqlerrm; end;
  perform tests.ok('owner revoking via the table (Settings -> Linked apps) kills the token');
end $$;

do $$ begin raise notice 'ALL % CHECKS PASSED', tests.get('n'); end $$;
