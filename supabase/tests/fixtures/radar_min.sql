-- Minimal slice of the live Mnemo schema (pg_dump -s of public.movies/activity/profiles,
-- 2026-12-02) so the app_links migration can be tested on a throwaway supabase/postgres.
-- Never run this against a real project.

-- auth.users and auth.uid() come with the supabase/postgres image.
create schema if not exists private;

do $$ begin
  create type public.media_type as enum ('movie', 'tv');
exception when duplicate_object then null; end $$;

create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text not null,
  display_name text,
  created_at timestamptz not null default now()
);

create table if not exists public.movies (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  tmdb_id bigint,
  imdb_id text,
  type public.media_type not null default 'movie',
  title text not null,
  director jsonb not null default '[]',
  cast_members jsonb not null default '[]',
  genres jsonb not null default '[]',
  release_date date,
  cover_url text,
  overview text,
  runtime integer,
  vote_average numeric,
  vote_count integer,
  tagline text,
  budget bigint,
  revenue bigint,
  production_companies jsonb not null default '[]',
  number_of_seasons integer,
  tmdb_status text,
  availability text[] not null default '{}',
  last_watched_position text,
  url text,
  in_watchlist boolean not null default true,
  in_progress boolean not null default false,
  watched boolean not null default false,
  times_watched integer not null default 0,
  status text,
  completed_at timestamptz,
  number_of_episodes integer,
  season_episode_counts jsonb not null default '{}',
  notes text,
  ratings jsonb not null default '{}',
  episodes_watched jsonb not null default '{}',
  episode_watch_dates jsonb not null default '{}',
  watch_dates jsonb not null default '[]',
  added_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.activity (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  movie_id uuid references public.movies (id) on delete set null,
  movie_title text,
  type text not null,
  media_type public.media_type,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);

alter table public.movies enable row level security;
alter table public.activity enable row level security;
grant all on public.movies, public.activity, public.profiles to anon, authenticated;
do $$ begin
  create policy movies_owner_all on public.movies to authenticated
    using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
exception when duplicate_object then null; end $$;
