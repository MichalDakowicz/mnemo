-- Matro <-> Mnemo link (contract: ../MNEMO-LINK.md, "Mnemo database").
-- Additive and idempotent: safe to run more than once in the SQL Editor.
-- Never alters or drops an existing table, column or policy.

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
create index if not exists app_links_user_id_idx on public.app_links (user_id);

create table if not exists public.app_link_codes (
  code        text primary key,
  app         text not null check (app in ('matro', 'mcp')),
  label       text,
  server_url  text,
  secret_hash text not null,
  user_id     uuid references auth.users (id) on delete cascade,
  link_id     uuid references public.app_links (id) on delete cascade,
  expires_at  timestamptz not null,
  approved_at timestamptz
);

create table if not exists public.app_link_library (
  link_id uuid not null references public.app_links (id) on delete cascade,
  tmdb_id integer not null check (tmdb_id > 0),
  type    text not null check (type in ('movie', 'tv')),
  primary key (link_id, tmdb_id, type)
);

create table if not exists public.app_link_events (
  link_id    uuid not null references public.app_links (id) on delete cascade,
  event_id   text not null,
  created_at timestamptz not null default now(),
  primary key (link_id, event_id)
);

alter table public.app_links        enable row level security;
alter table public.app_link_codes   enable row level security;
alter table public.app_link_library enable row level security;
alter table public.app_link_events  enable row level security;

-- Supabase's default privileges hand new public tables to anon/authenticated; take them back.
revoke all on public.app_links, public.app_link_codes, public.app_link_library, public.app_link_events
  from public, anon, authenticated;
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

-- movies has no updated_at trigger and the client never sets it, so link_pull(since)
-- would miss edits made in Mnemo. Touch it unless the writer set it on purpose (import).
create or replace function private.movies_touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.updated_at is not distinct from old.updated_at then
    new.updated_at := now();
  end if;
  return new;
end $$;

create or replace trigger movies_touch_updated_at
  before update on public.movies
  for each row execute function private.movies_touch_updated_at();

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

-- ---------------------------------------------------------------- linking

create or replace function public.link_start(p_app text, p_label text, p_server_url text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; -- 32 chars: byte % 32 is unbiased
  v_code    text;
  v_secret  text := private.app_link_random_token();
  v_expires timestamptz := now() + interval '10 minutes';
  b         bytea;
begin
  if p_app is null or p_app not in ('matro', 'mcp') then raise exception 'invalid_input'; end if;
  if p_label is not null and length(p_label) > 80 then raise exception 'invalid_input'; end if;
  if p_server_url is not null and (length(p_server_url) > 500 or p_server_url !~ '^https?://[^\s]+$') then
    raise exception 'invalid_input';
  end if;
  if p_app = 'matro' and p_server_url is null then raise exception 'invalid_input'; end if;

  delete from public.app_link_codes where expires_at < now() - interval '1 day';

  loop
    b := extensions.gen_random_bytes(8);
    select string_agg(substr(alphabet, get_byte(b, i) % 32 + 1, 1), '' order by i)
      into v_code from generate_series(0, 7) i;
    insert into public.app_link_codes (code, app, label, server_url, secret_hash, expires_at)
    values (v_code, p_app, p_label, p_server_url, private.app_link_hash(v_secret), v_expires)
    on conflict (code) do nothing;
    exit when found;
  end loop;

  return jsonb_build_object(
    'code', substr(v_code, 1, 4) || '-' || substr(v_code, 5, 4),
    'secret', v_secret,
    'expires_at', v_expires);
end $$;

create or replace function public.link_approve(p_code text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  c     public.app_link_codes;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into c from public.app_link_codes where code = private.app_link_code(p_code) for update;
  if c.code is null or c.link_id is not null or (c.user_id is not null and c.user_id <> v_uid) then
    raise exception 'invalid_code';
  end if;
  if c.user_id is null then
    if c.expires_at < now() then raise exception 'code_expired'; end if;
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
  select * into c from public.app_link_codes where code = private.app_link_code(p_code) for update;
  if c.code is null or p_secret is null or c.secret_hash <> private.app_link_hash(p_secret) then
    raise exception 'invalid_code';
  end if;
  if c.link_id is not null then
    return jsonb_build_object('status', 'linked'); -- the token went out on the first claim
  end if;
  if c.user_id is null then
    return jsonb_build_object('status', case when c.expires_at < now() then 'expired' else 'pending' end);
  end if;

  v_token := private.app_link_random_token();
  insert into public.app_links (user_id, app, label, server_url, token_hash, scopes)
  values (c.user_id, c.app, c.label, c.server_url, private.app_link_hash(v_token),
          case c.app when 'matro' then array['read', 'write'] else array['read'] end)
  returning id into v_link;
  update public.app_link_codes set link_id = v_link where code = c.code;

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

create or replace function public.link_pull(p_token text, p_since timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'read');
  v_items jsonb;
begin
  -- Mnemo stores an unrated score as 0 (or no key), so <= 0 goes out as null.
  select coalesce(jsonb_agg(jsonb_build_object(
           'tmdb_id', m.tmdb_id,
           'type', m.type,
           'rating', case when jsonb_typeof(m.ratings -> 'overall') = 'number'
                           and (m.ratings ->> 'overall')::numeric > 0
                          then m.ratings -> 'overall' end,
           'season_ratings', (
             select coalesce(jsonb_object_agg(s.key, s.value -> 'overall'), '{}'::jsonb)
               from jsonb_each(case when jsonb_typeof(m.ratings -> 'seasons') = 'object'
                                    then m.ratings -> 'seasons' else '{}'::jsonb end) s
              where jsonb_typeof(s.value -> 'overall') = 'number'
                and (s.value ->> 'overall')::numeric > 0),
           'in_watchlist', m.in_watchlist,
           'in_progress', m.in_progress,
           'watched', m.watched,
           'updated_at', m.updated_at)), '[]'::jsonb)
    into v_items
    from (select distinct on (mv.tmdb_id, mv.type) mv.*
            from public.movies mv
           where mv.user_id = l.user_id
             and mv.tmdb_id is not null
             and (p_since is null or mv.updated_at > p_since)
           order by mv.tmdb_id, mv.type, mv.updated_at desc) m;

  return jsonb_build_object('now', now(), 'items', v_items);
end $$;

create or replace function public.link_push_watch(p_token text, p_events jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'write');
  e         jsonb;
  v_id      text;
  v_tmdb    integer;
  v_type    text;
  v_season  integer;
  v_episode integer;
  v_at      timestamptz;
  v_key     text;
  v_old     jsonb;
  m         public.movies;
  v_started boolean;
  applied   jsonb := '[]';
  duplicate jsonb := '[]';
  unknown   jsonb := '[]';
begin
  if jsonb_typeof(p_events) is distinct from 'array' or jsonb_array_length(p_events) > 500 then
    raise exception 'invalid_input';
  end if;

  for e in select * from jsonb_array_elements(p_events) loop
    -- validate (any bad event rejects the whole batch, nothing applied)
    if jsonb_typeof(e) <> 'object'
       or jsonb_typeof(e -> 'event_id') is distinct from 'string'
       or length(e ->> 'event_id') not between 1 and 128
       or coalesce(e ->> 'tmdb_id', '') !~ '^[1-9][0-9]{0,8}$'
       or coalesce(e ->> 'type', '') not in ('movie', 'tv')
       or (e ? 'season' and jsonb_typeof(e -> 'season') <> 'null' and coalesce(e ->> 'season', '') !~ '^[0-9]{1,4}$')
       or (e ? 'episode' and jsonb_typeof(e -> 'episode') <> 'null' and coalesce(e ->> 'episode', '') !~ '^[0-9]{1,5}$')
       or jsonb_typeof(e -> 'watched_at') is distinct from 'string' then
      raise exception 'invalid_input';
    end if;
    v_id := e ->> 'event_id';
    v_tmdb := (e ->> 'tmdb_id')::integer;
    v_type := e ->> 'type';
    v_season := (e ->> 'season')::integer;
    v_episode := (e ->> 'episode')::integer;
    begin
      v_at := (e ->> 'watched_at')::timestamptz;
    exception when others then
      raise exception 'invalid_input';
    end;
    if v_at > now() + interval '1 day' or v_at < '1900-01-01'
       or (v_type = 'movie' and (v_season is not null or v_episode is not null))
       or (v_type = 'tv' and (v_season is null or v_episode is null or v_episode < 1)) then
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

    select * into m from public.movies
     where user_id = l.user_id and tmdb_id = v_tmdb and type = v_type::public.media_type
     order by updated_at desc limit 1
     for update;
    if m.id is null then
      unknown := unknown || to_jsonb(v_id); -- not recorded: a retry applies once the title exists
      continue;
    end if;

    if v_type = 'movie' then
      update public.movies set
        watch_dates   = case when jsonb_typeof(watch_dates) = 'array' then watch_dates else '[]'::jsonb end
                        || to_jsonb(private.app_link_iso(v_at)),
        watched       = true,
        in_progress   = false,
        status        = 'Completed',
        times_watched = times_watched + 1,
        completed_at  = greatest(completed_at, v_at),
        updated_at    = now()
      where id = m.id;
      insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
      values (l.user_id, m.id, m.title, 'completed', 'movie',
              jsonb_build_object('mediaType', 'movie', 'timesWatched', m.times_watched + 1, 'source', l.app));
    else
      v_key := 's' || v_season || 'e' || v_episode;
      v_old := m.episode_watch_dates -> v_key;
      v_started := not m.watched and not m.in_progress;
      update public.movies set
        episode_watch_dates = coalesce(episode_watch_dates, '{}'::jsonb) || jsonb_build_object(v_key,
          case jsonb_typeof(v_old)
            when 'array' then v_old
            when 'string' then jsonb_build_array(v_old)
            else '[]'::jsonb end || to_jsonb(private.app_link_iso(v_at))),
        episodes_watched = coalesce(episodes_watched, '{}'::jsonb) || jsonb_build_object(v_key, true),
        -- mirrors Mnemo's setToInProgress
        in_progress  = case when watched then in_progress else true end,
        in_watchlist = case when watched then in_watchlist else false end,
        status       = case when watched then status else 'Watching' end,
        updated_at   = now()
      where id = m.id;
      insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
      values (l.user_id, m.id, m.title, case when v_started then 'started_watching' else 'updated' end, 'tv',
              jsonb_build_object('mediaType', 'tv', 'season', v_season, 'episode', v_episode, 'source', l.app));
    end if;

    insert into public.app_link_events (link_id, event_id) values (l.id, v_id);
    applied := applied || to_jsonb(v_id);
  end loop;

  return jsonb_build_object('applied', applied, 'duplicate', duplicate, 'unknown', unknown);
end $$;

create or replace function public.link_push_rating(
  p_token text, p_tmdb_id integer, p_type text, p_season integer, p_value numeric, p_rated_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'write');
  m       public.movies;
  v_at    timestamptz := least(p_rated_at, now()); -- a fast clock must not win forever
  v_last  timestamptz;
  v_s     text := p_season::text;
  v_seas  jsonb;
begin
  if p_tmdb_id is null or p_tmdb_id < 1 or p_type is null or p_type not in ('movie', 'tv')
     or p_rated_at is null
     or (p_season is not null and (p_type <> 'tv' or p_season < 0))
     or (p_value is not null and (p_value < 0 or p_value > 5 or p_value * 10 <> trunc(p_value * 10))) then
    raise exception 'invalid_input';
  end if;

  select * into m from public.movies
   where user_id = l.user_id and tmdb_id = p_tmdb_id and type = p_type::public.media_type
   order by updated_at desc limit 1
   for update;
  if m.id is null then
    return jsonb_build_object('status', 'unknown');
  end if;

  -- Last rating of this title (or season): our own rows carry ratedAt; Mnemo's
  -- rating_changed rows (overall only) are dated by created_at.
  select max(coalesce((a.details ->> 'ratedAt')::timestamptz, a.created_at)) into v_last
    from public.activity a
   where a.user_id = l.user_id and a.movie_id = m.id
     and (a.type = 'rating_changed' or a.details ? 'ratedAt')
     and (a.details ->> 'season') is not distinct from v_s;
  if v_last is not null and v_at <= v_last then
    return jsonb_build_object('status', 'stale');
  end if;

  if p_season is null then
    update public.movies set
      ratings = case when p_value is null then ratings - 'overall'
                     else ratings || jsonb_build_object('overall', p_value) end,
      updated_at = now()
    where id = m.id;
  else
    v_seas := case when jsonb_typeof(m.ratings -> 'seasons') = 'object' then m.ratings -> 'seasons' else '{}'::jsonb end;
    v_seas := v_seas || jsonb_build_object(v_s,
      case when p_value is null
           then coalesce(case when jsonb_typeof(v_seas -> v_s) = 'object' then v_seas -> v_s end, '{}'::jsonb) - 'overall'
           else coalesce(case when jsonb_typeof(v_seas -> v_s) = 'object' then v_seas -> v_s end, '{}'::jsonb)
                || jsonb_build_object('overall', p_value) end);
    update public.movies set ratings = ratings || jsonb_build_object('seasons', v_seas), updated_at = now()
     where id = m.id;
  end if;

  -- Only a whole-title score is news (friend notifications); season scores and
  -- clears log as 'updated', which the feed and notifier ignore.
  insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
  values (l.user_id, m.id, m.title,
          case when p_season is null and p_value is not null then 'rating_changed' else 'updated' end,
          p_type::public.media_type,
          jsonb_strip_nulls(jsonb_build_object('mediaType', p_type, 'rating', p_value, 'season', p_season,
                                               'ratedAt', v_at, 'source', l.app)));
  return jsonb_build_object('status', 'applied');
end $$;

create or replace function public.link_set_library(p_token text, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  l public.app_links := private.app_link_for_token(p_token, 'write');
  v_count integer;
begin
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 50000
     or exists (select 1 from jsonb_array_elements(p_items) i
                 where jsonb_typeof(i) <> 'object'
                    or coalesce(i ->> 'tmdb_id', '') !~ '^[1-9][0-9]{0,8}$'
                    or coalesce(i ->> 'type', '') not in ('movie', 'tv')) then
    raise exception 'invalid_input';
  end if;

  delete from public.app_link_library where link_id = l.id;
  insert into public.app_link_library (link_id, tmdb_id, type)
  select distinct l.id, (i ->> 'tmdb_id')::integer, i ->> 'type' from jsonb_array_elements(p_items) i;
  get diagnostics v_count = row_count;
  return jsonb_build_object('count', v_count);
end $$;

-- ---------------------------------------------------------------- grants

revoke all on function private.movies_touch_updated_at() from public, anon, authenticated;
revoke all on function private.app_link_hash(text) from public, anon, authenticated;
revoke all on function private.app_link_random_token() from public, anon, authenticated;
revoke all on function private.app_link_code(text) from public, anon, authenticated;
revoke all on function private.app_link_for_token(text, text) from public, anon, authenticated;
revoke all on function private.app_link_iso(timestamptz) from public, anon, authenticated;

revoke all on function public.link_start(text, text, text) from public, anon, authenticated;
revoke all on function public.link_approve(text) from public, anon, authenticated;
revoke all on function public.link_claim(text, text) from public, anon, authenticated;
revoke all on function public.link_revoke(text) from public, anon, authenticated;
revoke all on function public.link_pull(text, timestamptz) from public, anon, authenticated;
revoke all on function public.link_push_watch(text, jsonb) from public, anon, authenticated;
revoke all on function public.link_push_rating(text, integer, text, integer, numeric, timestamptz) from public, anon, authenticated;
revoke all on function public.link_set_library(text, jsonb) from public, anon, authenticated;

grant execute on function public.link_start(text, text, text) to anon;
grant execute on function public.link_claim(text, text) to anon;
grant execute on function public.link_revoke(text) to anon;
grant execute on function public.link_pull(text, timestamptz) to anon;
grant execute on function public.link_push_watch(text, jsonb) to anon;
grant execute on function public.link_push_rating(text, integer, text, integer, numeric, timestamptz) to anon;
grant execute on function public.link_set_library(text, jsonb) to anon;
grant execute on function public.link_approve(text) to authenticated;
