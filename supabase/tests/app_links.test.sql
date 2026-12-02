-- Tests for migrations/*_app_links.sql. Throwaway database only, never a real project:
--
--   docker run --rm -d --name mnemo-linktest -e POSTGRES_PASSWORD=test supabase/postgres:17.6.1.136
--   psql -U postgres -f supabase/tests/fixtures/radar_min.sql
--   psql -U postgres -f supabase/migrations/20261202120000_app_links.sql   (twice: idempotency)
--   psql -U postgres -v ON_ERROR_STOP=1 -f supabase/tests/app_links.test.sql
--   docker rm -f mnemo-linktest
--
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
grant execute on all functions in schema tests to public;

-- seed: A has a film (603) and a show (1399); B has the same film
insert into auth.users (id) values
  ('00000000-0000-0000-0000-00000000000a'), ('00000000-0000-0000-0000-00000000000b');
insert into public.profiles (id, username, display_name) values
  ('00000000-0000-0000-0000-00000000000a', 'ann', 'Ann'), ('00000000-0000-0000-0000-00000000000b', 'bob', null);
insert into public.movies (user_id, tmdb_id, type, title, ratings, updated_at) values
  ('00000000-0000-0000-0000-00000000000a', 603, 'movie', 'The Matrix', '{}', now() - interval '1 day'),
  ('00000000-0000-0000-0000-00000000000a', 1399, 'tv', 'Game of Thrones',
   '{"overall": 0, "seasons": {"1": {"story": 4, "overall": 4}}}', now() - interval '1 day'),
  ('00000000-0000-0000-0000-00000000000b', 603, 'movie', 'The Matrix', '{}', now() - interval '1 day');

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
  perform tests.ok('claim before approval is pending');

  begin perform public.link_claim(tests.get('code'), 'x' || substr(tests.get('secret'), 2)); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_code', sqlerrm; end;
  begin perform public.link_claim('ZZZZ-ZZZZ', tests.get('secret')); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_code', sqlerrm; end;
  perform tests.ok('wrong secret or unknown code is invalid_code');

  begin perform public.link_approve(tests.get('code')); raise exception 'no error';
  exception when insufficient_privilege then null; end;
  perform tests.ok('anon cannot execute link_approve');
end $$;

do $$
declare r jsonb;
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000a');
  r := public.link_approve(lower(replace(tests.get('code'), '-', '')));
  assert r = '{"app": "matro", "label": "Living room", "server_url": "https://matro.example.com"}', r::text;
  perform tests.ok('A approves (lowercase, no dash accepted)');
end $$;

do $$
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  begin perform public.link_approve(tests.get('code')); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_code', sqlerrm; end;
  perform tests.ok('B cannot approve a code A approved');
end $$;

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
  begin perform public.link_approve(tests.get('code')); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_code', sqlerrm; end;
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

-- expired code
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_start('matro', null, 'https://matro.example.com');
  perform tests.put('code2', r ->> 'code');
  perform tests.put('secret2', r ->> 'secret');
end $$;
update public.app_link_codes set expires_at = now() - interval '1 minute'
 where code = replace(tests.get('code2'), '-', '');
do $$
begin
  set local role anon;
  assert public.link_claim(tests.get('code2'), tests.get('secret2')) = '{"status": "expired"}';
  perform tests.ok('unapproved code past expires_at is expired');
end $$;
do $$
begin
  perform tests.as_user('00000000-0000-0000-0000-00000000000b');
  begin perform public.link_approve(tests.get('code2')); raise exception 'no error';
  exception when others then assert sqlerrm = 'code_expired', sqlerrm; end;
  perform tests.ok('approving an expired code is code_expired');
end $$;

-- B links too (for isolation tests)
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

-- ------------------------------------------------------------ push_watch

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_watch(tests.get('tokenA'), '[
    {"event_id": "e1", "tmdb_id": 603, "type": "movie", "watched_at": "2026-12-01T20:00:00Z"},
    {"event_id": "e2", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 2, "watched_at": "2026-12-01T21:00:00Z"},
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
  assert m.completed_at = '2026-12-01T20:00:00Z' and m.updated_at > now() - interval '1 minute';
  perform tests.ok('film row: watched, times_watched+1, watch_dates, completed_at');

  select * into m from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 1399;
  assert m.episode_watch_dates = '{"s1e2": ["2026-12-01T21:00:00.000Z"]}', m.episode_watch_dates::text;
  assert m.episodes_watched = '{"s1e2": true}' and m.in_progress and not m.in_watchlist and not m.watched;
  assert not (m.episode_watch_dates ? 's0e1');
  perform tests.ok('episode row: episode_watch_dates, mirror, in_progress; season 0 not logged');

  assert (select array_agg(type order by type) from public.activity where user_id = '00000000-0000-0000-0000-00000000000a')
       = array['completed', 'started_watching'];
  assert (select details from public.activity where type = 'completed')
       = '{"source": "matro", "mediaType": "movie", "timesWatched": 1}';
  perform tests.ok('activity rows written');

  assert (select array_agg(event_id order by event_id) from public.app_link_events) = array['e1', 'e2', 'e4'];
  perform tests.ok('unknown event is not recorded');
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

  begin
    perform public.link_push_watch(tests.get('tokenA'), '[
      {"event_id": "e6", "tmdb_id": 603, "type": "movie", "watched_at": "2026-12-02T08:00:00Z"},
      {"event_id": "e7", "tmdb_id": "abc", "type": "movie", "watched_at": "2026-12-02T08:00:00Z"}]');
    raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_push_watch(tests.get('tokenA'), '[{"event_id": "e8", "tmdb_id": 1399, "type": "tv", "watched_at": "2026-12-02T08:00:00Z"}]');
    raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_push_watch(tests.get('tokenA'), '{"event_id": "e9"}'); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  perform tests.ok('duplicate retried, rewatch of an episode appended, bad batch rejected whole');
end $$;

do $$
declare m public.movies;
begin
  select * into m from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 603;
  assert m.times_watched = 1 and jsonb_array_length(m.watch_dates) = 1;
  select * into m from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 1399;
  assert m.episode_watch_dates = '{"s1e2": ["2026-12-01T21:00:00.000Z", "2026-12-02T08:00:00.000Z"]}';
  assert not exists (select 1 from public.app_link_events where event_id = 'e6');
  assert (select type from public.activity where details ->> 'episode' = '2' order by created_at desc, type desc limit 1) in ('updated', 'started_watching');
  assert (select count(*) from public.activity where type = 'updated') = 1;
  perform tests.ok('duplicate changed nothing, rejected batch left no trace');
end $$;

-- ------------------------------------------------------------ push_rating

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, 4.5, now() - interval '1 hour');
  assert r = '{"status": "applied"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, 2, now() - interval '2 hours');
  assert r = '{"status": "stale"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 999, 'movie', null, 2, now());
  assert r = '{"status": "unknown"}', r::text;
  r := public.link_push_rating(tests.get('tokenA'), 1399, 'tv', 1, 3.7, now() - interval '3 hours');
  assert r = '{"status": "applied"}', r::text;
  perform tests.ok('push_rating applied / stale (older) / unknown / season');

  begin perform public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, 4.55, now()); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, 5.1, now()); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  begin perform public.link_push_rating(tests.get('tokenA'), 603, 'movie', 1, 3, now()); raise exception 'no error';
  exception when others then assert sqlerrm = 'invalid_input', sqlerrm; end;
  perform tests.ok('rating off the 0.1 grid, above 5, or a season on a film is invalid_input');
end $$;

do $$
begin
  assert (select ratings from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 603)
       = '{"overall": 4.5}';
  assert (select ratings from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 1399)
       = '{"overall": 0, "seasons": {"1": {"story": 4, "overall": 3.7}}}';
  assert (select count(*) from public.activity where type = 'rating_changed') = 1;
  perform tests.ok('ratings jsonb written in place, season categories kept');
end $$;

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, null, now() - interval '30 minutes');
  assert r = '{"status": "applied"}', r::text;
end $$;
do $$
begin
  assert (select ratings from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 603) = '{}';
  perform tests.ok('null clears the rating');
end $$;

-- a rating made in Mnemo afterwards beats an older Matro rating
insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
select user_id, id, title, 'rating_changed', 'movie', '{"rating": 3, "mediaType": "movie"}'
  from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 603;
do $$
begin
  set local role anon;
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, 5, now() - interval '10 minutes') = '{"status": "stale"}';
  assert public.link_push_rating(tests.get('tokenA'), 603, 'movie', null, 5, now() + interval '1 hour') = '{"status": "applied"}';
  perform tests.ok('newer Mnemo rating wins over an older Matro one; future rated_at is clamped but applies');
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
end $$;
do $$
begin
  assert (select array_agg(tmdb_id) from public.app_link_library l join public.app_links a on a.id = l.link_id
           where a.user_id = '00000000-0000-0000-0000-00000000000a') = array[11];
  perform tests.ok('set_library replaces the set, dedupes, validates');
end $$;

-- ------------------------------------------------------------ pull

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), null);
  assert jsonb_array_length(r -> 'items') = 2, r::text;
  assert (select i from jsonb_array_elements(r -> 'items') i where i ->> 'tmdb_id' = '1399')
       - 'updated_at' = '{"type": "tv", "rating": null, "tmdb_id": 1399, "watched": false, "in_progress": true,
                          "in_watchlist": false, "season_ratings": {"1": 3.7}}',
       r::text;
  assert (select i ->> 'rating' from jsonb_array_elements(r -> 'items') i where i ->> 'tmdb_id' = '603') = '5';
  perform tests.ok('pull returns only own titles with rating (0 -> null) and season_ratings');

  r := public.link_pull(tests.get('tokenA'), now() + interval '1 minute');
  assert r -> 'items' = '[]' and (r ->> 'now')::timestamptz = now();
  perform tests.put('since', public.link_pull(tests.get('tokenA'), null) ->> 'now');
  perform tests.ok('pull since filters by updated_at and returns now');
end $$;

-- an edit made in Mnemo (no updated_at in the write) must show up in the next pull
update public.movies set notes = 'edited in mnemo'
 where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 1399;
do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_pull(tests.get('tokenA'), tests.get('since')::timestamptz);
  assert jsonb_array_length(r -> 'items') = 1 and r -> 'items' -> 0 ->> 'tmdb_id' = '1399', r::text;
  perform tests.ok('movies updated_at trigger makes Mnemo edits visible to pull');
end $$;

-- ------------------------------------------------------------ isolation

do $$
declare r jsonb;
begin
  set local role anon;
  r := public.link_push_watch(tests.get('tokenB'), '[{"event_id": "e1", "tmdb_id": 1399, "type": "tv", "season": 1, "episode": 1, "watched_at": "2026-12-01T20:00:00Z"}]');
  assert r = '{"applied": [], "duplicate": [], "unknown": ["e1"]}', r::text; -- A's e1 is not B's duplicate
  assert public.link_push_rating(tests.get('tokenB'), 1399, 'tv', null, 1, now()) = '{"status": "unknown"}';
  r := public.link_pull(tests.get('tokenB'), null);
  assert jsonb_array_length(r -> 'items') = 1 and r -> 'items' -> 0 ->> 'tmdb_id' = '603', r::text;
  assert r -> 'items' -> 0 -> 'rating' = 'null' and r -> 'items' -> 0 -> 'watched' = 'false', r::text;
end $$;
do $$
begin
  assert (select times_watched from public.movies where user_id = '00000000-0000-0000-0000-00000000000b') = 0;
  assert (select ratings from public.movies where user_id = '00000000-0000-0000-0000-00000000000b') = '{}';
  assert (select episode_watch_dates from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 1399) ? 's1e2'
     and not (select episode_watch_dates from public.movies where user_id = '00000000-0000-0000-0000-00000000000a' and tmdb_id = 1399) ? 's1e1';
  perform tests.ok('token of B cannot read or touch A''s rows (and vice versa)');
end $$;

-- ------------------------------------------------------------ table access

do $$
declare n int;
begin
  set local role anon;
  begin perform 1 from public.app_links; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.app_link_codes; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.app_link_library; raise exception 'no error'; exception when insufficient_privilege then null; end;
  begin perform 1 from public.app_link_events; raise exception 'no error'; exception when insufficient_privilege then null; end;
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

-- ------------------------------------------------------------ scopes, revoke

insert into public.app_links (user_id, app, token_hash, scopes)
values ('00000000-0000-0000-0000-00000000000a', 'mcp',
        encode(sha256(convert_to(repeat('m', 43), 'UTF8')), 'hex'), array['read']);
do $$
begin
  set local role anon;
  assert jsonb_array_length(public.link_pull(repeat('m', 43), null) -> 'items') = 2;
  begin perform public.link_push_watch(repeat('m', 43), '[]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'scope_denied', sqlerrm; end;
  begin perform public.link_set_library(repeat('m', 43), '[]'); raise exception 'no error';
  exception when others then assert sqlerrm = 'scope_denied', sqlerrm; end;
  perform tests.ok('read-only link can pull but not write');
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
