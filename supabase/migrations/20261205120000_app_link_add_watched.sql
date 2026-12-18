-- Matro adds a watched title Mnemo does not have yet (contract: ../MNEMO-LINK.md, decision 2).
-- A watch event may carry `title` (and `year`); when the title is not in the user's library the
-- row is created off the watchlist and the watch is logged on it, instead of answering `unknown`.
-- Without `title` the old behaviour stays. Needs 20261202120000_app_links.sql first.
-- Additive and idempotent: link_push_watch replaced with the same signature, owner and grants.

begin;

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
  v_title   text;
  v_year    integer;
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
      -- Matro names the title it watched: add it (off the watchlist) so the watch lands. Without a
      -- usable title the event stays unknown and a retry applies once the title exists.
      v_title := case when jsonb_typeof(e -> 'title') = 'string' then nullif(btrim(left(e ->> 'title', 300)), '') end;
      v_year  := case when (e ->> 'year') ~ '^[12][0-9]{3}$' and jsonb_typeof(e -> 'year') = 'number'
                      then (e ->> 'year')::integer end;
      if v_title is null then
        unknown := unknown || to_jsonb(v_id);
        continue;
      end if;
      insert into public.movies (user_id, tmdb_id, type, title, release_date, in_watchlist)
      values (l.user_id, v_tmdb, v_type::public.media_type, v_title,
              case when v_year is not null then make_date(v_year, 1, 1) end, false)
      returning * into m;
      insert into public.activity (user_id, movie_id, movie_title, type, media_type, details)
      values (l.user_id, m.id, m.title, 'added', v_type::public.media_type,
              jsonb_build_object('mediaType', v_type, 'source', l.app));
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

commit;
