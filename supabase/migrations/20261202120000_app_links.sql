-- Matro <-> Mnemo link (contract: ../MNEMO-LINK.md, "Mnemo database").
-- Additive and idempotent: safe to run more than once in the SQL Editor.
-- Never alters or drops an existing table, column or policy.
-- One transaction, so no new table is ever reachable before its grants and RLS are in place.

begin;

create extension if not exists pgcrypto with schema extensions;
create schema if not exists private;

-- ---------------------------------------------------------------- tables

create table if not exists public.app_links (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade,
  app          text not null check (app in ('matro', 'mcp')),
  label        text,
  server_url   text,
  token_hash   text not null unique,
  scopes       text[] not null default '{}',
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
revoke all on public.app_links from public, anon, authenticated;
alter table public.app_links enable row level security;
create index if not exists app_links_user_id_idx on public.app_links (user_id);

create table if not exists public.app_link_codes (
  code           text primary key,
  app            text not null check (app in ('matro', 'mcp')),
  label          text,
  server_url     text,
  secret_hash    text not null,
  user_id        uuid references auth.users (id) on delete cascade,
  link_id        uuid references public.app_links (id) on delete cascade,
  expires_at     timestamptz not null,
  approved_at    timestamptz,
  requester_ip   text,
  last_polled_at timestamptz
);
revoke all on public.app_link_codes from public, anon, authenticated;
alter table public.app_link_codes enable row level security;
create index if not exists app_link_codes_expires_at_idx on public.app_link_codes (expires_at);
do $$
begin
  if (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'app_link_codes'
        and column_name in ('requester_ip', 'last_polled_at')) <> 2 then
    raise exception 'public.app_link_codes exists without requester_ip/last_polled_at, so it predates this migration. '
      'It only holds 10-minute pairing codes: drop it by hand and run this file again.';
  end if;
end $$;

create table if not exists public.app_link_library (
  link_id uuid not null references public.app_links (id) on delete cascade,
  tmdb_id integer not null check (tmdb_id > 0),
  type    text not null check (type in ('movie', 'tv')),
  primary key (link_id, tmdb_id, type)
);
revoke all on public.app_link_library from public, anon, authenticated;
alter table public.app_link_library enable row level security;

create table if not exists public.app_link_events (
  link_id    uuid not null references public.app_links (id) on delete cascade,
  event_id   text not null,
  created_at timestamptz not null default now(),
  primary key (link_id, event_id)
);
revoke all on public.app_link_events from public, anon, authenticated;
alter table public.app_link_events enable row level security;

-- Commit-safe change cursor for link_pull, per title key (not per row, so the next-oldest
-- duplicate shows up when the canonical row is deleted or re-keyed): the xid of the last
-- transaction that changed a field the link reads. Metadata refreshes do not move it.
create table if not exists private.title_sync (
  user_id     uuid not null references auth.users (id) on delete cascade,
  tmdb_id     bigint not null,
  type        public.media_type not null,
  changed_xid xid8 not null,
  primary key (user_id, tmdb_id, type)
);
revoke all on private.title_sync from public, anon, authenticated;
create index if not exists title_sync_user_xid_idx on private.title_sync (user_id, changed_xid);

-- Issuance budgets for link_start ('global', 'ip:<addr>'), charged atomically per 10 minutes.
create table if not exists private.app_link_budget (
  key          text primary key,
  window_start timestamptz not null,
  n            integer not null
);
revoke all on private.app_link_budget from public, anon, authenticated;

-- movie_save ids already applied, so a retried save is a no-op (swept after a day). Scoped
-- to the movie (whose owner movie_save has checked), so one user's ids say nothing about,
-- and cannot block, another's.
create table if not exists private.movie_saves (
  movie_id   uuid not null references public.movies (id) on delete cascade,
  save_id    uuid not null,
  created_at timestamptz not null default now(),
  primary key (movie_id, save_id)
);
create index if not exists movie_saves_created_at_idx on private.movie_saves (created_at);
revoke all on private.movie_saves from public, anon, authenticated;

-- When each score (whole title: season null) last changed, from Mnemo or from a link.
create table if not exists private.rating_clock (
  movie_id uuid not null references public.movies (id) on delete cascade,
  season   integer,
  rated_at timestamptz not null,
  constraint rating_clock_key unique nulls not distinct (movie_id, season)
);
revoke all on private.rating_clock from public, anon, authenticated;

-- Failed link_approve / link_preview attempts per user, for the guess throttle.
create table if not exists private.app_link_approve_failures (
  user_id      uuid primary key,
  window_start timestamptz not null,
  failures     integer not null
);
revoke all on private.app_link_approve_failures from public, anon, authenticated;

grant select on public.app_links, public.app_link_library to authenticated;
grant update (revoked_at) on public.app_links to authenticated;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'app_links' and policyname = 'app_links_owner_read') then
    create policy app_links_owner_read on public.app_links for select to authenticated
      using ((select auth.uid()) = user_id);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'app_links' and policyname = 'app_links_owner_revoke') then
    create policy app_links_owner_revoke on public.app_links for update to authenticated
      using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'app_link_library' and policyname = 'app_link_library_owner_read') then
    create policy app_link_library_owner_read on public.app_link_library for select to authenticated
      using (exists (select 1 from public.app_links l
                      where l.id = link_id and l.user_id = (select auth.uid()) and l.revoked_at is null));
  end if;
end $$;

-- ---------------------------------------------------------------- helpers

create or replace function private.app_link_hash(p_value text)
returns text language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(p_value, 'UTF8')), 'hex')
$$;

-- 32 random bytes, base64url, no padding (43 chars).
create or replace function private.app_link_random_token()
returns text language sql volatile set search_path = '' as $$
  select translate(encode(extensions.gen_random_bytes(32), 'base64'), E'+/=\n', '-_')
$$;

-- 'abcd-2345' / 'ABCD2345' -> 'ABCD2345'; null when it cannot be a code.
create or replace function private.app_link_code(p_code text)
returns text language sql immutable set search_path = '' as $$
  select c from (select upper(regexp_replace(coalesce(p_code, ''), '[\s-]', '', 'g')) as c) x
   where c ~ '^[A-HJ-NP-Z2-9]{8}$'
$$;

create or replace function private.app_link_scopes(p_app text)
returns text[] language sql immutable set search_path = '' as $$
  select case p_app when 'matro' then array['read', 'write'] else array['read'] end
$$;

-- Resolves a token to its live link (and stamps last_used_at), or raises invalid_link.
create or replace function private.app_link_for_token(p_token text, p_scope text)
returns public.app_links language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'invalid_link';
  end if;
  update public.app_links set last_used_at = now()
   where token_hash = private.app_link_hash(p_token) and revoked_at is null
  returning * into l;
  if l.id is null then
    raise exception 'invalid_link';
  end if;
  if p_scope is not null and not (p_scope = any (l.scopes)) then
    raise exception 'scope_denied';
  end if;
  return l;
end $$;

-- Mnemo stores watch timestamps as JS ISO strings.
create or replace function private.app_link_iso(p_at timestamptz)
returns text language sql stable set search_path = '' as $$
  select to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- A stamp Mnemo's readers would keep (Date.parse in lib/watchDates, lib/episodes), parsed the
-- same way: Postgres-only words ('now', 'epoch', 'infinity') have no four-digit year and drop
-- out; a bare year is 1 January UTC; an ISO day past the month's end rolls over as in JS
-- (2026-02-30 is 2 March). Parity cases: supabase/tests/app_links.test.sql, lib/dateParity.test.ts.
create or replace function private.app_link_try_ts(p_value text)
returns timestamptz language plpgsql stable set search_path = '' as $$
declare v timestamptz;
begin
  if p_value is null or p_value !~ '\d{4}' then return null; end if;
  if p_value ~ '^\d{4}$' then return make_timestamptz(p_value::integer, 1, 1, 0, 0, 0, 'UTC'); end if;
  begin
    v := p_value::timestamptz;
  exception when others then
    if p_value !~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])' then return null; end if;
    v := ((make_date(left(p_value, 4)::integer, substr(p_value, 6, 2)::integer, 1)
           + (substr(p_value, 9, 2)::integer - 1))::text || substr(p_value, 11))::timestamptz;
  end;
  return case when isfinite(v) then v end;
exception when others then
  return null;
end $$;

-- Mnemo's read rule for one watch log (lib/watchDates, lib/episodes): an array or a bare
-- value; epoch-ms numbers become ISO; unparseable entries drop out; oldest first.
create or replace function private.app_link_stamps(p_raw jsonb)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(s order by private.app_link_try_ts(s)), '[]'::jsonb)
    from (select case jsonb_typeof(v)
                   when 'number' then private.app_link_iso(to_timestamp((v #>> '{}')::double precision / 1000))
                   when 'string' then v #>> '{}' end as s
            from jsonb_array_elements(case jsonb_typeof(p_raw)
                                        when 'array' then p_raw
                                        when 'null' then '[]'::jsonb
                                        else jsonb_build_array(p_raw) end) v) x
   where s is not null and private.app_link_try_ts(s) is not null
$$;

-- The whole episode log through the same rule; keys left with no stamps are removed.
create or replace function private.app_link_episode_log(p_raw jsonb)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(key, st), '{}'::jsonb)
    from (select key, private.app_link_stamps(value) st
            from jsonb_each(case when jsonb_typeof(p_raw) = 'object' then p_raw else '{}'::jsonb end)) x
   where jsonb_array_length(st) > 0
$$;

-- lib/episodes: watched episodes (log ∪ ticked mirror) and the show's watch count (the minimum
-- per-episode count; 0 while any of number_of_episodes is unwatched), plus when that pass
-- ended: the latest of each episode's show_count-th stamp. Keys are grouped by their numeric
-- season and episode, so a legacy 's01e02' and 's1e2' are one episode. When
-- season_episode_counts is a {season: count} object (as cardInfo.nextEpisode reads it), only
-- episodes that exist in it count; otherwise every key does, as in Mnemo.
create or replace function private.app_link_show_counts(p_log jsonb, p_mirror jsonb, p_episodes integer, p_counts jsonb,
                                                        out watched_keys integer, out show_count integer,
                                                        out pass_end timestamptz)
language sql stable set search_path = '' as $$
  with counts as (
    select key::integer s, (value #>> '{}')::integer n
      from jsonb_each(case when jsonb_typeof(p_counts) = 'object' then p_counts else '{}'::jsonb end)
     where key ~ '^[0-9]{1,3}$' and jsonb_typeof(value) = 'number' and (value #>> '{}') ~ '^[0-9]{1,5}$'
       and key::integer > 0 and (value #>> '{}')::integer > 0),
  raw as (
    select k, case when k ~ '^s[0-9]{1,3}e[0-9]{1,5}$'
                   then 's' || substring(k from '^s([0-9]+)')::integer || 'e' || substring(k from 'e([0-9]+)$')::integer
                   else k end g
      from (select jsonb_object_keys(p_log) k
            union
            select key from jsonb_each(case when jsonb_typeof(p_mirror) = 'object' then p_mirror else '{}'::jsonb end)
             where value = 'true'::jsonb) ks),
  keys as (
    select * from raw
     where not exists (select 1 from counts)
        or exists (select 1 from counts
                    where raw.g ~ '^s[0-9]+e[0-9]+$'
                      and counts.s = substring(raw.g from '^s([0-9]+)')::integer
                      and substring(raw.g from 'e([0-9]+)$')::integer between 1 and counts.n)),
  stamps as (
    select keys.g, private.app_link_try_ts(v #>> '{}') ts
      from keys, jsonb_array_elements(case when jsonb_typeof(p_log -> keys.k) = 'array' then p_log -> keys.k else '[]'::jsonb end) v),
  per as (
    select g, greatest((select count(*) from stamps where stamps.g = gs.g), 1) c
      from (select distinct g from keys) gs),
  agg as (
    select count(*)::integer wk,
           case when count(*) = 0 then 0
                when coalesce(p_episodes, 0) > 0 and count(*) < p_episodes then 0
                else min(c)::integer end sc
      from per)
  select wk, sc,
         case when sc > 0 then (select max(ts) from (select ts, row_number() over (partition by g order by ts) rn from stamps) x
                                 where rn = sc) end
    from agg
$$;

-- One ratings object in Mnemo's shape (types/movie.ts Ratings), whatever was stored: a legacy
-- flat season score 4.5 reads as {"overall": 4.5}; 0, missing or junk reads as null (unrated).
create or replace function private.app_link_rating(p_value jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_object_agg(k, case
           when jsonb_typeof(p_value) = 'number' and k = 'overall' and (p_value #>> '{}')::numeric > 0 then p_value
           when jsonb_typeof(p_value) = 'object' and jsonb_typeof(p_value -> k) = 'number'
                and (p_value ->> k)::numeric > 0 then p_value -> k end)
    from unnest(array['overall', 'story', 'acting', 'ending', 'enjoyment']) k
$$;

-- {"1": {overall, story, acting, ending, enjoyment}} for every season with any score.
create or replace function private.app_link_season_ratings(p_ratings jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select coalesce(jsonb_object_agg(key, private.app_link_rating(value)), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(p_ratings -> 'seasons') = 'object' then p_ratings -> 'seasons' else '{}'::jsonb end)
   where jsonb_strip_nulls(private.app_link_rating(value)) <> '{}'::jsonb
$$;

-- The row a link acts on when a user has the same title twice: the oldest one, chosen and
-- locked in one statement. If that row vanished while we waited for its lock (FOR UPDATE then
-- skips it and LIMIT can come back empty), look again.
create or replace function private.app_link_title(p_user uuid, p_tmdb integer, p_type text)
returns public.movies language plpgsql volatile set search_path = '' as $$
declare m public.movies;
begin
  for i in 1..3 loop
    select * into m from public.movies
     where user_id = p_user and tmdb_id = p_tmdb and type = p_type::public.media_type
     order by added_at, id limit 1
     for update;
    if m.id is not null then return m; end if;
    if not exists (select 1 from public.movies
                    where user_id = p_user and tmdb_id = p_tmdb and type = p_type::public.media_type) then
      return m;
    end if;
  end loop;
  return m;
end $$;

-- PostgREST error body without a rollback: the attempt counter must survive the failure.
-- supabase-js reads this exactly like a raised error (error.message = p_kind).
create or replace function private.app_link_soft_error(p_kind text)
returns jsonb language plpgsql set search_path = '' as $$
begin
  perform set_config('response.status', '400', true);
  return jsonb_build_object('code', 'P0001', 'message', p_kind, 'details', null, 'hint', null);
end $$;

-- 10 failed approve/preview attempts per user per 15 minutes. guess_open locks the user's
-- counter row (resetting a stale window) before the code is looked at, so concurrent
-- attempts queue on it and each sees the charges of the ones before.
create or replace function private.app_link_guess_open(p_uid uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_failures integer;
begin
  insert into private.app_link_approve_failures (user_id, window_start, failures)
  values (p_uid, now(), 0) on conflict (user_id) do nothing;
  update private.app_link_approve_failures set
    window_start = case when window_start <= now() - interval '15 minutes' then now() else window_start end,
    failures     = case when window_start <= now() - interval '15 minutes' then 0 else failures end
   where user_id = p_uid
  returning failures into v_failures;
  return v_failures < 10;
end $$;

create or replace function private.app_link_guess_failed(p_uid uuid, p_kind text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  update private.app_link_approve_failures set failures = failures + 1 where user_id = p_uid;
  return private.app_link_soft_error(p_kind);
end $$;

-- One atomic charge against a link_start budget: false once p_limit codes went out in the
-- current 10-minute window.
create or replace function private.app_link_charge(p_key text, p_limit integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  insert into private.app_link_budget (key, window_start, n) values (p_key, now(), 0) on conflict (key) do nothing;
  update private.app_link_budget set
    window_start = case when window_start <= now() - interval '10 minutes' then now() else window_start end,
    n            = case when window_start <= now() - interval '10 minutes' then 1 else n + 1 end
   where key = p_key and (window_start <= now() - interval '10 minutes' or n < p_limit);
  return found;
end $$;

-- Expired codes, stale counters and old save ids. pg_cron runs it every 15 minutes where it
-- exists (live); without pg_cron link_start and movie_save call it with a small limit instead.
create or replace function private.app_link_sweep(p_limit integer)
returns void language sql security definer set search_path = '' as $$
  delete from public.app_link_codes where code in (
    select code from public.app_link_codes where expires_at < now() - interval '1 day' limit p_limit);
  delete from private.app_link_approve_failures where user_id in (
    select user_id from private.app_link_approve_failures where window_start < now() - interval '1 day' limit p_limit);
  delete from private.app_link_budget where key in (
    select key from private.app_link_budget where window_start < now() - interval '1 day' limit p_limit);
  delete from private.movie_saves where (movie_id, save_id) in (
    select movie_id, save_id from private.movie_saves where created_at < now() - interval '1 day' limit p_limit);
$$;

-- ---------------------------------------------------------------- triggers

-- Touches the title key (old and new) of every row change the link can see, including
-- deletes and re-keys, so the title's canonical row is re-sent whichever row that now is.
create or replace function private.movies_sync_touch()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op in ('UPDATE', 'DELETE') and old.tmdb_id is not null then
    insert into private.title_sync (user_id, tmdb_id, type, changed_xid)
    values (old.user_id, old.tmdb_id, old.type, pg_current_xact_id())
    on conflict (user_id, tmdb_id, type) do update set changed_xid = excluded.changed_xid;
  end if;
  if tg_op in ('INSERT', 'UPDATE') and new.tmdb_id is not null then
    insert into private.title_sync (user_id, tmdb_id, type, changed_xid)
    values (new.user_id, new.tmdb_id, new.type, pg_current_xact_id())
    on conflict (user_id, tmdb_id, type) do update set changed_xid = excluded.changed_xid;
  end if;
  return null;
end $$;

create or replace trigger movies_sync_insert
  after insert on public.movies
  for each row execute function private.movies_sync_touch();
create or replace trigger movies_sync_update
  after update of user_id, tmdb_id, type, added_at, ratings, in_watchlist, in_progress, watched on public.movies
  for each row
  when ((old.user_id, old.tmdb_id, old.type, old.added_at, old.ratings, old.in_watchlist, old.in_progress, old.watched)
        is distinct from (new.user_id, new.tmdb_id, new.type, new.added_at, new.ratings, new.in_watchlist, new.in_progress, new.watched))
  execute function private.movies_sync_touch();
create or replace trigger movies_sync_delete
  after delete on public.movies
  for each row execute function private.movies_sync_touch();

-- Stamps rating_clock for every ratings object (title, or one season) that changed. A link
-- push passes its own rated_at through app_link.rated_at; an edit made in Mnemo is stamped
-- with the clock at the write (the row is locked by then), and a clock never moves back.
create or replace function private.movies_rating_clock()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_at  timestamptz := coalesce(nullif(current_setting('app_link.rated_at', true), '')::timestamptz, clock_timestamp());
  v_old jsonb := case when tg_op = 'UPDATE' then old.ratings else '{}'::jsonb end;
begin
  if private.app_link_rating(v_old) is distinct from private.app_link_rating(new.ratings) then
    insert into private.rating_clock as rc (movie_id, season, rated_at) values (new.id, null, v_at)
    on conflict on constraint rating_clock_key do update set rated_at = greatest(rc.rated_at, excluded.rated_at);
  end if;
  insert into private.rating_clock as rc (movie_id, season, rated_at)
  select new.id, k::integer, v_at
    from (select jsonb_object_keys(case when jsonb_typeof(v_old -> 'seasons') = 'object' then v_old -> 'seasons' else '{}'::jsonb end) k
          union
          select jsonb_object_keys(case when jsonb_typeof(new.ratings -> 'seasons') = 'object' then new.ratings -> 'seasons' else '{}'::jsonb end)) ks
   where k ~ '^[0-9]{1,3}$'
     and private.app_link_rating(v_old -> 'seasons' -> k) is distinct from private.app_link_rating(new.ratings -> 'seasons' -> k)
  on conflict on constraint rating_clock_key do update set rated_at = greatest(rc.rated_at, excluded.rated_at);
  return null;
end $$;

create or replace function private.rating_clock_touch()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into private.title_sync (user_id, tmdb_id, type, changed_xid)
  select m.user_id, m.tmdb_id, m.type, pg_current_xact_id() from public.movies m
   where m.id = new.movie_id and m.tmdb_id is not null
  on conflict (user_id, tmdb_id, type) do update set changed_xid = excluded.changed_xid;
  return null;
end $$;

create or replace trigger rating_clock_touch
  after insert or update of rated_at on private.rating_clock
  for each row execute function private.rating_clock_touch();

create or replace trigger movies_rating_clock_insert
  after insert on public.movies
  for each row execute function private.movies_rating_clock();
create or replace trigger movies_rating_clock_update
  after update of ratings on public.movies
  for each row when (old.ratings is distinct from new.ratings)
  execute function private.movies_rating_clock();

-- Ratings that predate the clock, dated by the latest evidence there is: Mnemo's
-- rating_changed activity for whole-title scores, and the row's own updated_at / added_at
-- (a rating cannot be older than its row, nor newer than the last write that bumped it).
insert into private.rating_clock (movie_id, season, rated_at)
select m.id, null, greatest(m.updated_at, m.added_at,
                            (select max(a.created_at) from public.activity a where a.movie_id = m.id and a.type = 'rating_changed'))
  from public.movies m
 where jsonb_strip_nulls(private.app_link_rating(m.ratings)) <> '{}'::jsonb
on conflict on constraint rating_clock_key do nothing;
insert into private.rating_clock (movie_id, season, rated_at)
select m.id, s.key::integer, greatest(m.updated_at, m.added_at)
  from public.movies m, jsonb_each(case when jsonb_typeof(m.ratings -> 'seasons') = 'object' then m.ratings -> 'seasons' else '{}'::jsonb end) s
 where s.key ~ '^[0-9]{1,3}$' and jsonb_strip_nulls(private.app_link_rating(s.value)) <> '{}'::jsonb
on conflict on constraint rating_clock_key do nothing;

-- A revoke is final and dated by the server: null -> now(), never back, never re-dated.
create or replace function private.app_links_revoke_once()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.revoked_at is not null then
    if new.revoked_at is distinct from old.revoked_at then raise exception 'link_revoked'; end if;
  elsif new.revoked_at is not null then
    new.revoked_at := now();
  end if;
  return new;
end $$;

create or replace trigger app_links_revoke_once
  before update of revoked_at on public.app_links
  for each row execute function private.app_links_revoke_once();

-- ---------------------------------------------------------------- linking

create or replace function public.link_start(p_app text, p_label text, p_server_url text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 32 chars: byte % 32 is unbiased
  v_code    text;
  v_secret  text := private.app_link_random_token();
  v_expires timestamptz := now() + interval '10 minutes';
  v_headers jsonb;
  v_ip      text;
  b         bytea;
begin
  if p_app is null or p_app not in ('matro', 'mcp') then raise exception 'invalid_input'; end if;
  if p_label is not null and length(p_label) > 80 then raise exception 'invalid_input'; end if;
  if p_server_url is not null and (length(p_server_url) > 500 or p_server_url !~ '^https?://[^\s]+$') then
    raise exception 'invalid_input';
  end if;
  if p_app = 'matro' and p_server_url is null then raise exception 'invalid_input'; end if;

  begin
    v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    v_headers := null;
  end;
  -- Mnemo's API is only reachable through the Cloudflare tunnel, which sets cf-connecting-ip
  -- to the real client and overwrites any copy the client sent; x-forwarded-for is not trusted.
  v_ip := left(nullif(trim(v_headers ->> 'cf-connecting-ip'), ''), 64);

  -- Atomic budgets per 10 minutes (a refusal rolls its charges back): 10 codes per IP, 500 in all.
  if (v_ip is not null and not private.app_link_charge('ip:' || v_ip, 10))
     or not private.app_link_charge('global', 500) then
    raise exception 'rate_limited';
  end if;

  if not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron') then
    perform private.app_link_sweep(20);
  end if;

  loop
    b := extensions.gen_random_bytes(8);
    select string_agg(substr(alphabet, get_byte(b, i) % 32 + 1, 1), '' order by i)
      into v_code from generate_series(0, 7) i;
    insert into public.app_link_codes (code, app, label, server_url, secret_hash, expires_at, requester_ip)
    values (v_code, p_app, p_label, p_server_url, private.app_link_hash(v_secret), v_expires, v_ip)
    on conflict (code) do nothing;
    exit when found;
  end loop;

  return jsonb_build_object(
    'code', substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4),
    'secret', v_secret,
    'expires_at', v_expires);
end $$;

-- What the approve page shows before anything is bound. Read-only apart from the guess counter.
create or replace function public.link_preview(p_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  c     public.app_link_codes;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if not private.app_link_guess_open(v_uid) then return private.app_link_soft_error('rate_limited'); end if;
  select * into c from public.app_link_codes where code = private.app_link_code(p_code);
  if c.code is null then
    return private.app_link_guess_failed(v_uid, 'invalid_code');
  end if;
  if c.expires_at < clock_timestamp() then -- before the approved check: an old approved code says expired
    return private.app_link_guess_failed(v_uid, 'code_expired');
  end if;
  if c.link_id is not null or c.user_id is not null then
    return private.app_link_guess_failed(v_uid, 'invalid_code');
  end if;
  return jsonb_build_object('app', c.app, 'label', c.label, 'server_url', c.server_url,
                            'scopes', private.app_link_scopes(c.app), 'expires_at', c.expires_at);
end $$;

create or replace function public.link_approve(p_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  c     public.app_link_codes;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if not private.app_link_guess_open(v_uid) then return private.app_link_soft_error('rate_limited'); end if;
  select * into c from public.app_link_codes where code = private.app_link_code(p_code) for update;
  if c.code is null then
    return private.app_link_guess_failed(v_uid, 'invalid_code');
  end if;
  if c.expires_at < clock_timestamp() then
    return private.app_link_guess_failed(v_uid, 'code_expired');
  end if;
  if c.link_id is not null or (c.user_id is not null and c.user_id <> v_uid) then
    return private.app_link_guess_failed(v_uid, 'invalid_code');
  end if;
  if c.user_id is null then
    update public.app_link_codes set user_id = v_uid, approved_at = now() where code = c.code;
  end if;
  return jsonb_build_object('app', c.app, 'label', c.label, 'server_url', c.server_url);
end $$;

create or replace function public.link_claim(p_code text, p_secret text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c       public.app_link_codes;
  v_token text;
  v_link  uuid;
  v_name  text;
begin
  -- The secret is checked before the row lock, so guessers cannot hold a real code's row;
  -- everything is checked again under the lock.
  select * into c from public.app_link_codes where code = private.app_link_code(p_code);
  if c.code is null or p_secret is null or c.secret_hash <> private.app_link_hash(p_secret) then
    raise exception 'invalid_code';
  end if;
  select * into c from public.app_link_codes where code = c.code for update;
  if c.code is null or c.secret_hash <> private.app_link_hash(p_secret) then
    raise exception 'invalid_code';
  end if;
  if c.link_id is not null then
    return jsonb_build_object('status', 'linked'); -- the token went out on the first claim
  end if;
  if c.expires_at < clock_timestamp() then
    return jsonb_build_object('status', 'expired');
  end if;
  if c.last_polled_at > clock_timestamp() - interval '1 second' then
    raise exception 'rate_limited';
  end if;
  if c.user_id is null then
    update public.app_link_codes set last_polled_at = clock_timestamp() where code = c.code;
    return jsonb_build_object('status', 'pending');
  end if;

  v_token := private.app_link_random_token();
  insert into public.app_links (user_id, app, label, server_url, token_hash, scopes)
  values (c.user_id, c.app, c.label, c.server_url, private.app_link_hash(v_token), private.app_link_scopes(c.app))
  returning id into v_link;
  update public.app_link_codes set link_id = v_link, last_polled_at = clock_timestamp() where code = c.code;

  select coalesce(p.display_name, p.username) into v_name from public.profiles p where p.id = c.user_id;
  return jsonb_build_object('status', 'linked', 'token', v_token, 'user_id', c.user_id, 'display_name', v_name);
end $$;

create or replace function public.link_revoke(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, null);
begin
  update public.app_links set revoked_at = now() where id = l.id;
  return jsonb_build_object('ok', true);
end $$;

-- ---------------------------------------------------------------- sync

-- The old (text, timestamptz) draft was never applied anywhere; drop it so no stale overload lingers.
drop function if exists public.link_pull(text, timestamptz);

-- p_cursor: null for everything, else the cursor the previous pull returned. Rows changed
-- by any transaction that had not committed when that pull ran are always included again.
create or replace function public.link_pull(p_token text, p_cursor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'read');
  v_since  xid8;
  v_items  jsonb;
  v_cursor text;
begin
  if p_cursor is not null then
    if p_cursor !~ '^[0-9]{1,20}$' then raise exception 'invalid_input'; end if;
    begin
      v_since := p_cursor::xid8;
    exception when others then
      raise exception 'invalid_input'; -- beyond 2^64
    end;
    if v_since > pg_snapshot_xmax(pg_current_snapshot()) then
      raise exception 'invalid_input'; -- a cursor from the future was never issued here
    end if;
  end if;
  -- Taken before the read: anything the read cannot see yet has an xid >= this xmin.
  v_cursor := pg_snapshot_xmin(pg_current_snapshot())::text;

  select coalesce(jsonb_agg(jsonb_build_object(
           'tmdb_id', m.tmdb_id,
           'type', m.type,
           'ratings', private.app_link_rating(m.ratings),
           'season_ratings', private.app_link_season_ratings(m.ratings),
           -- when each ratings object last changed (also when it was cleared); null = never
           'ratings_at', (select rc.rated_at from private.rating_clock rc where rc.movie_id = m.id and rc.season is null),
           'season_ratings_at', (select coalesce(jsonb_object_agg(rc.season::text, rc.rated_at), '{}'::jsonb)
                                   from private.rating_clock rc where rc.movie_id = m.id and rc.season is not null),
           'in_watchlist', m.in_watchlist,
           'in_progress', m.in_progress,
           'watched', m.watched,
           'updated_at', m.updated_at) order by m.tmdb_id, m.type), '[]'::jsonb)
    into v_items
    from (select distinct on (mv.tmdb_id, mv.type) mv.*
            from public.movies mv
           where mv.user_id = l.user_id and mv.tmdb_id is not null
           order by mv.tmdb_id, mv.type, mv.added_at, mv.id) m
   where v_since is null
      or exists (select 1 from private.title_sync s
                  where s.user_id = l.user_id and s.tmdb_id = m.tmdb_id and s.type = m.type and s.changed_xid >= v_since);

  return jsonb_build_object('cursor', v_cursor, 'items', v_items);
end $$;

create or replace function public.link_push_watch(p_token text, p_events jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'write');
  iso_re constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$';
  e         jsonb;
  v_id      text;
  v_tmdb    integer;
  v_type    text;
  v_season  integer;
  v_episode integer;
  v_at      timestamptz;
  v_key     text;
  m         public.movies;
  v_dates   jsonb;
  v_log     jsonb;
  v_mirror  jsonb;
  v_before  record;
  v_after   record;
  v_undated integer;
  v_total   integer;
  v_done    boolean;
  v_watched boolean;
  v_kind    text;
  applied   jsonb := '[]';
  duplicate jsonb := '[]';
  unknown   jsonb := '[]';
begin
  if p_events is null or octet_length(p_events::text) > 262144
     or jsonb_typeof(p_events) <> 'array' or jsonb_array_length(p_events) > 500 then
    raise exception 'invalid_input';
  end if;

  for e in select * from jsonb_array_elements(p_events) loop
    -- validate (any bad event rejects the whole batch, nothing applied)
    if jsonb_typeof(e) <> 'object'
       or jsonb_typeof(e -> 'event_id') is distinct from 'string'
       or length(e ->> 'event_id') not between 1 and 128
       or jsonb_typeof(e -> 'tmdb_id') is distinct from 'number' or (e ->> 'tmdb_id') !~ '^[1-9][0-9]{0,8}$'
       or coalesce(e ->> 'type', '') not in ('movie', 'tv')
       or coalesce(jsonb_typeof(e -> 'season'), 'null') not in ('null', 'number')
       or coalesce(jsonb_typeof(e -> 'episode'), 'null') not in ('null', 'number')
       or (jsonb_typeof(e -> 'season') = 'number' and (e ->> 'season') !~ '^[0-9]{1,3}$')
       or (jsonb_typeof(e -> 'episode') = 'number' and (e ->> 'episode') !~ '^[1-9][0-9]{0,4}$')
       or jsonb_typeof(e -> 'watched_at') is distinct from 'string' or (e ->> 'watched_at') !~ iso_re then
      raise exception 'invalid_input';
    end if;
    v_id := e ->> 'event_id';
    v_tmdb := (e ->> 'tmdb_id')::integer;
    v_type := e ->> 'type';
    v_season := (e ->> 'season')::integer;
    v_episode := (e ->> 'episode')::integer;
    v_at := private.app_link_try_ts(e ->> 'watched_at');
    if v_at is null or v_at > now() + interval '1 day' or v_at < '1900-01-01'
       or (v_type = 'movie' and (v_season is not null or v_episode is not null))
       or (v_type = 'tv' and (v_season is null or v_episode is null)) then
      raise exception 'invalid_input';
    end if;

    if exists (select 1 from public.app_link_events where link_id = l.id and event_id = v_id) then
      duplicate := duplicate || to_jsonb(v_id);
      continue;
    end if;

    -- Season 0 (specials) is not logged; acknowledge so the outbox drops it.
    if v_type = 'tv' and v_season = 0 then
      insert into public.app_link_events (link_id, event_id) values (l.id, v_id);
      applied := applied || to_jsonb(v_id);
      continue;
    end if;

    m := private.app_link_title(l.user_id, v_tmdb, v_type);
    if m.id is null then
      unknown := unknown || to_jsonb(v_id); -- not recorded: a retry applies once the title exists
      continue;
    end if;

    if v_type = 'movie' then
      -- lib/watchDates: the log, or completed_at alone for a row older than the log
      v_dates := private.app_link_stamps(m.watch_dates);
      if jsonb_array_length(v_dates) = 0 and m.completed_at is not null then
        v_dates := jsonb_build_array(private.app_link_iso(m.completed_at));
      end if;
      -- what Mnemo reads as the total before this watch (watched with no count = one watch)
      v_total := greatest(m.times_watched, jsonb_array_length(v_dates), case when m.watched then 1 else 0 end) + 1;
      v_dates := private.app_link_stamps(v_dates || to_jsonb(private.app_link_iso(v_at)));
      update public.movies set
        watch_dates   = v_dates,
        watched       = true,
        in_progress   = false,
        status        = 'Completed',
        times_watched = v_total,
        completed_at  = (v_dates ->> (jsonb_array_length(v_dates) - 1))::timestamptz,
        updated_at    = now()
      where id = m.id;
      v_kind := case when m.watched then 'updated' else 'completed' end;
      insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
      values (l.user_id, m.id, m.title, v_kind, 'movie',
              jsonb_build_object('mediaType', 'movie', 'timesWatched', v_total, 'source', l.app));
    else
      -- lib/episodes + editForm.buildMoviePayload: log the episode, then finish the show
      -- (and absorb undated watches) exactly as ticking its last episode in Mnemo would.
      v_key := 's' || v_season || 'e' || v_episode;
      v_log := private.app_link_episode_log(m.episode_watch_dates);
      v_mirror := case when jsonb_typeof(m.episodes_watched) = 'object' then m.episodes_watched else '{}'::jsonb end;
      v_before := private.app_link_show_counts(v_log, v_mirror, m.number_of_episodes, m.season_episode_counts);
      v_undated := greatest(0, m.times_watched - v_before.show_count);
      v_log := v_log || jsonb_build_object(v_key,
        private.app_link_stamps(coalesce(v_log -> v_key, '[]'::jsonb) || to_jsonb(private.app_link_iso(v_at))));
      -- mergeEpisodeMirror: stored ticks plus every key the log has
      v_mirror := v_mirror || (select jsonb_object_agg(k, true) from jsonb_object_keys(v_log) k);
      v_after := private.app_link_show_counts(v_log, v_mirror, m.number_of_episodes, m.season_episode_counts);
      v_done := coalesce(m.number_of_episodes, 0) > 0 and v_after.watched_keys >= m.number_of_episodes;
      v_watched := m.watched or v_done;
      v_undated := greatest(0, v_undated - greatest(0, v_after.show_count - v_before.show_count));
      v_total := case when v_watched then greatest(v_after.show_count + v_undated, 1) else m.times_watched end;

      update public.movies set
        episode_watch_dates = v_log,
        episodes_watched    = v_mirror,
        watched       = v_watched,
        in_progress   = case when v_done then false when m.watched then in_progress else true end,
        in_watchlist  = case when v_done or not m.watched then false else in_watchlist end,
        status        = case when v_done then 'Completed' when m.watched then status else 'Watching' end,
        times_watched = v_total,
        completed_at  = case when v_watched and v_total > v_before.show_count + greatest(0, m.times_watched - v_before.show_count)
                             then coalesce(v_after.pass_end, v_at) else completed_at end, -- when the pass ended
        updated_at    = now()
      where id = m.id;
      v_kind := case when v_done and not m.watched then 'completed'
                     when not m.watched and not m.in_progress then 'started_watching'
                     else 'updated' end;
      insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
      values (l.user_id, m.id, m.title, v_kind, 'tv',
              jsonb_build_object('mediaType', 'tv', 'season', v_season, 'episode', v_episode, 'source', l.app)
              || case when v_kind = 'completed' then jsonb_build_object('timesWatched', v_total) else '{}'::jsonb end);
    end if;

    insert into public.app_link_events (link_id, event_id) values (l.id, v_id);
    applied := applied || to_jsonb(v_id);
  end loop;

  return jsonb_build_object('applied', applied, 'duplicate', duplicate, 'unknown', unknown);
end $$;

-- The never-applied draft took one score (p_value numeric); drop it so no stale overload lingers.
drop function if exists public.link_push_rating(text, integer, text, integer, numeric, timestamptz);

-- One whole ratings object for a title (p_season null) or one season, on Mnemo's scales:
-- overall 0-5 in 0.1 steps (PreciseSlider), categories 0-5 in 0.5 steps (TickRating);
-- null, missing or 0 = unrated. Written the way Mnemo's save writes it (editForm.buildMoviePayload):
-- every key present, 0 for unrated; a film title carries the categories, a series title only
-- overall (its categories live per season); nothing is derived (auto-calc is a button in Mnemo).
create or replace function public.link_push_rating(
  p_token text, p_tmdb_id integer, p_type text, p_season integer, p_ratings jsonb, p_rated_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'write');
  cats    constant text[] := array['story', 'acting', 'ending', 'enjoyment'];
  m       public.movies;
  v_at    timestamptz := least(p_rated_at, now()); -- a fast clock must not win forever
  v_last  timestamptz;
  v_s     text := p_season::text;
  v_new   jsonb;
  v_old   jsonb;
  v_seas  jsonb;
  k       text;
begin
  if p_tmdb_id is null or p_tmdb_id < 1 or p_type is null or p_type not in ('movie', 'tv')
     or p_rated_at is null
     or (p_season is not null and (p_type <> 'tv' or p_season not between 0 and 999))
     or jsonb_typeof(p_ratings) is distinct from 'object' or octet_length(p_ratings::text) > 1024
     or exists (select 1 from jsonb_object_keys(p_ratings) x where x <> 'overall' and x <> all (cats)) then
    raise exception 'invalid_input';
  end if;
  foreach k in array array['overall'] || cats loop
    if coalesce(jsonb_typeof(p_ratings -> k), 'null') not in ('null', 'number')
       or (jsonb_typeof(p_ratings -> k) = 'number' and (
             (p_ratings ->> k)::numeric not between 0 and 5
          or (p_ratings ->> k)::numeric * (case when k = 'overall' then 10 else 2 end)
             <> trunc((p_ratings ->> k)::numeric * (case when k = 'overall' then 10 else 2 end))))
       -- a series title has no categories in Mnemo; a non-zero one would vanish on its next save
       or (p_type = 'tv' and p_season is null and k <> 'overall'
           and jsonb_typeof(p_ratings -> k) = 'number' and (p_ratings ->> k)::numeric > 0) then
      raise exception 'invalid_input';
    end if;
  end loop;

  m := private.app_link_title(l.user_id, p_tmdb_id, p_type); -- locked: serialises with Mnemo's own edits
  if m.id is null then
    return jsonb_build_object('status', 'unknown');
  end if;

  select rated_at into v_last from private.rating_clock
   where movie_id = m.id and season is not distinct from p_season;
  if v_last is not null and v_at <= v_last then
    return jsonb_build_object('status', 'stale');
  end if;

  select jsonb_object_agg(x, case when jsonb_typeof(p_ratings -> x) = 'number' then p_ratings -> x else '0'::jsonb end)
    into v_new
    from unnest(case when p_type = 'movie' or p_season is not null then array['overall'] || cats else array['overall'] end) x;

  perform set_config('app_link.rated_at', v_at::text, true);
  if p_season is null then
    v_old := private.app_link_rating(m.ratings);
    update public.movies set ratings = ratings || v_new, updated_at = now() where id = m.id;
  else
    v_seas := case when jsonb_typeof(m.ratings -> 'seasons') = 'object' then m.ratings -> 'seasons' else '{}'::jsonb end;
    v_old := private.app_link_rating(v_seas -> v_s);
    update public.movies set ratings = ratings || jsonb_build_object('seasons', v_seas || jsonb_build_object(v_s, v_new)),
                             updated_at = now()
     where id = m.id;
  end if;
  perform set_config('app_link.rated_at', '', true);
  -- an unchanged object fires no trigger, but this push is still the newest word on it
  insert into private.rating_clock (movie_id, season, rated_at) values (m.id, p_season, v_at)
  on conflict on constraint rating_clock_key do update set rated_at = excluded.rated_at;

  -- Only a changed positive whole-title overall is news to friends ('rating_changed', as Mnemo
  -- logs it); any other change logs 'updated' (feed and notifier skip it); no change, nothing.
  if v_old is distinct from private.app_link_rating(v_new) then
    insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
    values (l.user_id, m.id, m.title,
            case when p_season is null and (v_new ->> 'overall')::numeric > 0
                      and (v_old -> 'overall') is distinct from (v_new -> 'overall') then 'rating_changed'
                 else 'updated' end,
            p_type::public.media_type,
            jsonb_strip_nulls(jsonb_build_object(
              'mediaType', p_type, 'season', p_season, 'source', l.app,
              'rating', case when (v_new ->> 'overall')::numeric > 0 then v_new -> 'overall' end)));
  end if;
  return jsonb_build_object('status', 'applied');
end $$;

create or replace function public.link_set_library(p_token text, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'write');
  v_count integer;
begin
  if p_items is null or octet_length(p_items::text) > 2097152
     or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 50000
     or exists (select 1 from jsonb_array_elements(p_items) i
                 where jsonb_typeof(i) <> 'object'
                    or jsonb_typeof(i -> 'tmdb_id') is distinct from 'number'
                    or (i ->> 'tmdb_id') !~ '^[1-9][0-9]{0,8}$'
                    or coalesce(i ->> 'type', '') not in ('movie', 'tv')) then
    raise exception 'invalid_input';
  end if;

  delete from public.app_link_library where link_id = l.id;
  insert into public.app_link_library (link_id, tmdb_id, type)
  select distinct l.id, (i ->> 'tmdb_id')::integer, i ->> 'type' from jsonb_array_elements(p_items) i;
  get diagnostics v_count = row_count;
  return jsonb_build_object('count', v_count);
end $$;

-- ---------------------------------------------------------------- Mnemo's own edits

-- The title page's save, as one transaction under the row lock, idempotent per p_save_id (a
-- retry of a save that already landed changes nothing). History is read with Mnemo's rules
-- before anything is applied, the edits are applied at the finest grain, and the derived
-- fields come from the merged row, so a watch or rating that arrived from Matro while the
-- page was open survives an unrelated edit.
--   p_fields: changed plain columns (snake_case, as toMovieRow names them), plus
--             undated_watches when the page changed it (watches with no date behind them)
--   p_ops:    ratings:          {set: {overall|story|acting|ending|enjoyment: number|null},
--                                seasons: {"<n>": null | {<field>: number|null}}}
--             episodes:         {"s1e2": {add: [stamp…], remove: [stamp…]}}
--             episodes_watched: {"s1e2": true | null}
--             watch_dates:      {add: [stamp…], remove: [stamp…]}      (films)
-- null removes. Removing a stamp drops one entry with the same instant. Added stamps must lie in
-- 1900-01-01 .. now() + 1 day; at most 500 stamps per add/remove and 1000 episode keys. The
-- watch total is derived from the merged log whenever a log op or undated_watches comes in:
-- dated watches (a film's stamps, a series' full passes) + undated. Returns {ok, duplicate}.
drop function if exists public.movie_patch_json(uuid, jsonb); -- never applied anywhere


-- One pass, each stamp parsed once: removing an instant n times drops its first n entries.
create or replace function private.app_link_stamp_ops(p_stamps jsonb, p_ops jsonb)
returns jsonb language sql stable set search_path = '' as $$
  with stamps as (
    select v, o, private.app_link_try_ts(v #>> '{}') t from jsonb_array_elements(p_stamps) with ordinality x(v, o)),
  ranked as (
    select v, o, t, row_number() over (partition by t order by o) rn from stamps),
  gone as (
    select private.app_link_try_ts(x #>> '{}') t, count(*) n
      from jsonb_array_elements(coalesce(p_ops -> 'remove', '[]')) x group by 1)
  -- new stamps are written in one format, whatever spelling the client used
  select private.app_link_stamps(
    coalesce((select jsonb_agg(r.v order by r.o) from ranked r left join gone g on g.t = r.t
               where r.rn > coalesce(g.n, 0)), '[]')
    || coalesce((select jsonb_agg(private.app_link_iso(private.app_link_try_ts(a #>> '{}')))
                   from jsonb_array_elements(coalesce(p_ops -> 'add', '[]')) a), '[]'))
$$;

create or replace function public.movie_save(p_movie_id uuid, p_fields jsonb, p_ops jsonb, p_save_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  key_re  constant text := '^s(0|[1-9][0-9]{0,2})e[1-9][0-9]{0,4}$';
  cats    constant text[] := array['overall', 'story', 'acting', 'ending', 'enjoyment'];
  plain   constant text[] := array['tmdb_id', 'imdb_id', 'type', 'title', 'director', 'cast_members', 'genres',
    'release_date', 'cover_url', 'overview', 'runtime', 'vote_average', 'vote_count', 'tagline', 'budget', 'revenue',
    'production_companies', 'number_of_seasons', 'number_of_episodes', 'tmdb_status', 'availability', 'status',
    'in_watchlist', 'in_progress', 'watched', 'times_watched', 'completed_at', 'last_watched_position', 'notes', 'url',
    'season_episode_counts', 'undated_watches'];
  v_uid   uuid := auth.uid();
  v_fields jsonb := coalesce(p_fields, '{}');
  v_ops   jsonb := coalesce(p_ops, '{}');
  m       public.movies;
  r       public.movies;
  v_rat   jsonb;
  v_seas  jsonb;
  v_cur   jsonb;
  v_log   jsonb;
  v_mir   jsonb;
  v_dates jsonb;
  v_dated integer;
  v_old   record;
  v_new   record;
  v_undated integer;
  e       record;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if p_movie_id is null or p_save_id is null
     or jsonb_typeof(v_fields) <> 'object' or jsonb_typeof(v_ops) <> 'object'
     or octet_length(v_fields::text) + octet_length(v_ops::text) > 262144
     or exists (select 1 from jsonb_object_keys(v_fields) k where k <> all (plain))
     or (v_fields ? 'undated_watches' and coalesce(v_fields ->> 'undated_watches', '') !~ '^[0-9]{1,6}$')
     or exists (select 1 from jsonb_object_keys(v_ops) k
                 where k not in ('ratings', 'episodes', 'episodes_watched', 'watch_dates')
                    or jsonb_typeof(v_ops -> k) <> 'object') then
    raise exception 'invalid_input';
  end if;
  -- validate every op before touching the row
  if exists (select 1 from jsonb_object_keys(coalesce(v_ops -> 'ratings', '{}')) k where k not in ('set', 'seasons'))
     or coalesce(jsonb_typeof(v_ops -> 'ratings' -> 'set'), 'object') <> 'object'
     or coalesce(jsonb_typeof(v_ops -> 'ratings' -> 'seasons'), 'object') <> 'object'
     or exists (select 1 from jsonb_each(coalesce(v_ops -> 'ratings' -> 'set', '{}')) f
                 where f.key <> all (cats) or jsonb_typeof(f.value) not in ('null', 'number')
                    or (jsonb_typeof(f.value) = 'number' and (f.value #>> '{}')::numeric not between 0 and 5))
     or exists (select 1 from jsonb_each(coalesce(v_ops -> 'ratings' -> 'seasons', '{}')) sn
                 where sn.key !~ '^[0-9]{1,3}$' or jsonb_typeof(sn.value) not in ('null', 'object')
                    or (jsonb_typeof(sn.value) = 'object' and exists (
                          select 1 from jsonb_each(sn.value) f
                           where f.key <> all (cats) or jsonb_typeof(f.value) not in ('null', 'number')
                              or (jsonb_typeof(f.value) = 'number' and (f.value #>> '{}')::numeric not between 0 and 5))))
     or (select count(*) from jsonb_object_keys(coalesce(v_ops -> 'episodes', '{}'))) > 1000
     or (select count(*) from jsonb_object_keys(coalesce(v_ops -> 'episodes_watched', '{}'))) > 1000
     or exists (select 1 from jsonb_each(coalesce(v_ops -> 'episodes', '{}')) f
                 where f.key !~ key_re or jsonb_typeof(f.value) <> 'object'
                    or exists (select 1 from jsonb_each(f.value) o
                                where o.key not in ('add', 'remove') or jsonb_typeof(o.value) <> 'array'
                                   or jsonb_array_length(o.value) > 500
                                   or exists (select 1 from jsonb_array_elements(o.value) v
                                               where jsonb_typeof(v) <> 'string' or private.app_link_try_ts(v #>> '{}') is null
                                                  or (o.key = 'add' and private.app_link_try_ts(v #>> '{}')
                                                        not between '1900-01-01'::timestamptz and now() + interval '1 day'))))
     or exists (select 1 from jsonb_each(coalesce(v_ops -> 'episodes_watched', '{}')) f
                 where f.key !~ key_re or f.value not in ('true'::jsonb, 'null'::jsonb))
     or exists (select 1 from jsonb_each(coalesce(v_ops -> 'watch_dates', '{}')) f
                 where f.key not in ('add', 'remove') or jsonb_typeof(f.value) <> 'array'
                    or jsonb_array_length(f.value) > 500
                    or exists (select 1 from jsonb_array_elements(f.value) v
                                where jsonb_typeof(v) <> 'string' or private.app_link_try_ts(v #>> '{}') is null
                                   or (f.key = 'add' and private.app_link_try_ts(v #>> '{}')
                                         not between '1900-01-01'::timestamptz and now() + interval '1 day'))) then
    raise exception 'invalid_input';
  end if;

  select * into m from public.movies where id = p_movie_id and user_id = v_uid for update;
  if m.id is null then raise exception 'not_found'; end if;
  if v_fields = '{}' and v_ops = '{}' then
    return jsonb_build_object('ok', true, 'duplicate', false); -- nothing to apply, nothing to remember
  end if;
  insert into private.movie_saves (movie_id, save_id) values (m.id, p_save_id) on conflict (movie_id, save_id) do nothing;
  if not found then
    return jsonb_build_object('ok', true, 'duplicate', true);
  end if;
  if not exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron') then
    perform private.app_link_sweep(20);
  end if;

  -- history as Mnemo reads it, before any field of this save is applied
  v_dates := private.app_link_stamps(m.watch_dates);
  if jsonb_array_length(v_dates) = 0 and m.completed_at is not null then
    v_dates := jsonb_build_array(private.app_link_iso(m.completed_at));
  end if;
  v_dated := jsonb_array_length(v_dates);
  v_log := private.app_link_episode_log(m.episode_watch_dates);
  v_mir := case when jsonb_typeof(m.episodes_watched) = 'object' then m.episodes_watched else '{}'::jsonb end;
  v_old := private.app_link_show_counts(v_log, v_mir, m.number_of_episodes, m.season_episode_counts);

  begin
    r := jsonb_populate_record(m, v_fields - 'undated_watches');
  exception when others then
    raise exception 'invalid_input';
  end;

  if v_ops ? 'ratings' then
    v_rat := case when jsonb_typeof(m.ratings) = 'object' then m.ratings else '{}'::jsonb end;
    for e in select * from jsonb_each(coalesce(v_ops -> 'ratings' -> 'set', '{}')) loop
      v_rat := case when jsonb_typeof(e.value) = 'null' then v_rat - e.key else v_rat || jsonb_build_object(e.key, e.value) end;
    end loop;
    if v_ops -> 'ratings' ? 'seasons' then
      v_seas := case when jsonb_typeof(v_rat -> 'seasons') = 'object' then v_rat -> 'seasons' else '{}'::jsonb end;
      for e in select * from jsonb_each(v_ops -> 'ratings' -> 'seasons') loop
        if jsonb_typeof(e.value) = 'null' then
          v_seas := v_seas - e.key;
        else
          v_cur := case jsonb_typeof(v_seas -> e.key)
                     when 'object' then v_seas -> e.key
                     when 'number' then jsonb_build_object('overall', v_seas -> e.key) -- legacy flat score
                     else '{}'::jsonb end;
          v_cur := (v_cur - array(select key from jsonb_each(e.value) where jsonb_typeof(value) = 'null'))
                   || coalesce((select jsonb_object_agg(key, value) from jsonb_each(e.value) where jsonb_typeof(value) <> 'null'), '{}');
          v_seas := v_seas || jsonb_build_object(e.key, v_cur);
        end if;
      end loop;
      v_rat := v_rat || jsonb_build_object('seasons', v_seas);
    end if;
    r.ratings := v_rat;
  end if;

  if v_ops ? 'episodes' or v_ops ? 'episodes_watched' then
    for e in select * from jsonb_each(coalesce(v_ops -> 'episodes', '{}')) loop
      v_log := v_log || jsonb_build_object(e.key, private.app_link_stamp_ops(coalesce(v_log -> e.key, '[]'), e.value));
      if jsonb_array_length(v_log -> e.key) = 0 then v_log := v_log - e.key; end if;
    end loop;
    for e in select * from jsonb_each(coalesce(v_ops -> 'episodes_watched', '{}')) loop
      v_mir := case when e.value = 'true'::jsonb then v_mir || jsonb_build_object(e.key, true) else v_mir - e.key end;
    end loop;
    -- mergeEpisodeMirror: the ticks plus every key the merged log has
    v_mir := v_mir || coalesce((select jsonb_object_agg(k, true) from jsonb_object_keys(v_log) k), '{}');
    r.episode_watch_dates := v_log;
    r.episodes_watched := v_mir;
  end if;
  if r.type = 'tv' and (v_ops ? 'episodes' or v_ops ? 'episodes_watched' or v_fields ? 'undated_watches') then
    -- editForm.buildMoviePayload on the merged log: finished when every episode is
    -- watched, total = full passes + undated watches (the page's, if it changed them)
    v_new := private.app_link_show_counts(v_log, v_mir, r.number_of_episodes, r.season_episode_counts);
    v_undated := coalesce((v_fields ->> 'undated_watches')::integer, greatest(0, m.times_watched - v_old.show_count));
    if coalesce(r.number_of_episodes, 0) > 0 and v_new.watched_keys >= r.number_of_episodes then
      r.watched := true; r.in_progress := false; r.in_watchlist := false; r.status := 'Completed';
    end if;
    r.times_watched := case when r.watched then greatest(v_new.show_count + v_undated, 1) else 0 end;
    -- a pass that ends in this save and adds a watch dates the finish, a rewatch too (as
    -- link_push_watch and editForm do); a pass that only dates an undated watch leaves it as
    -- it was, null included. A row stored unwatched counts as gaining its watch here.
    if r.watched and r.times_watched > m.times_watched and (v_new.show_count > v_old.show_count or not m.watched) then
      r.completed_at := coalesce(v_new.pass_end, r.completed_at);
    end if;
  end if;

  if v_ops ? 'watch_dates' then
    v_dates := private.app_link_stamp_ops(v_dates, v_ops -> 'watch_dates');
    r.watch_dates := v_dates;
    -- lib/watchDates: completed_at is the latest dated watch
    r.completed_at := case when jsonb_array_length(v_dates) > 0
                           then (v_dates ->> (jsonb_array_length(v_dates) - 1))::timestamptz end;
  end if;
  if r.type = 'movie' and (v_ops ? 'watch_dates' or v_fields ? 'undated_watches') then
    -- lib/watchCounts: total = the merged log's stamps + undated, so a watch Matro logged
    -- meanwhile is counted and the next save does not trim its stamp
    v_undated := coalesce((v_fields ->> 'undated_watches')::integer, greatest(0, m.times_watched - v_dated));
    r.times_watched := case when r.watched then greatest(jsonb_array_length(v_dates) + v_undated, 1) else 0 end;
  end if;

  update public.movies set
    tmdb_id = r.tmdb_id, imdb_id = r.imdb_id, type = r.type, title = r.title, director = r.director,
    cast_members = r.cast_members, genres = r.genres, release_date = r.release_date, cover_url = r.cover_url,
    overview = r.overview, runtime = r.runtime, vote_average = r.vote_average, vote_count = r.vote_count,
    tagline = r.tagline, budget = r.budget, revenue = r.revenue, production_companies = r.production_companies,
    number_of_seasons = r.number_of_seasons, number_of_episodes = r.number_of_episodes, tmdb_status = r.tmdb_status,
    availability = r.availability, status = r.status, in_watchlist = r.in_watchlist, in_progress = r.in_progress,
    watched = r.watched, times_watched = r.times_watched, completed_at = r.completed_at,
    last_watched_position = r.last_watched_position, notes = r.notes, url = r.url,
    season_episode_counts = r.season_episode_counts, ratings = r.ratings, watch_dates = r.watch_dates,
    episode_watch_dates = r.episode_watch_dates, episodes_watched = r.episodes_watched, updated_at = now()
  where id = m.id;
  return jsonb_build_object('ok', true, 'duplicate', false);
end $$;

-- ---------------------------------------------------------------- cleanup

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('app-link-sweep', '*/15 * * * *', 'select private.app_link_sweep(10000)');
  end if;
end $$;

-- ---------------------------------------------------------------- grants

do $$
declare f regprocedure;
begin
  -- every function this file owns: nobody but the definer-rights wrappers may call them
  for f in select p.oid::regprocedure from pg_proc p
            where (p.pronamespace = 'private'::regnamespace
                   and (p.proname like 'app\_link%' or p.proname in ('movies_sync_touch', 'movies_rating_clock', 'rating_clock_touch')))
               or (p.pronamespace = 'public'::regnamespace and p.proname like 'link\_%')
  loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
end $$;

grant execute on function public.link_start(text, text, text) to anon;
grant execute on function public.link_claim(text, text) to anon;
grant execute on function public.link_revoke(text) to anon;
grant execute on function public.link_pull(text, text) to anon;
grant execute on function public.link_push_watch(text, jsonb) to anon;
grant execute on function public.link_push_rating(text, integer, text, integer, jsonb, timestamptz) to anon;
grant execute on function public.link_set_library(text, jsonb) to anon;
grant execute on function public.link_preview(text) to authenticated;
grant execute on function public.link_approve(text) to authenticated;
revoke all on function public.movie_save(uuid, jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.movie_save(uuid, jsonb, jsonb, uuid) to authenticated;

commit;
