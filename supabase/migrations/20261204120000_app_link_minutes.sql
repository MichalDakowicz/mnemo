-- Matro sends how long a title runs in its files: a film's length, or a show's typical episode
-- (contract: ../MNEMO-LINK.md, link_set_library). Mnemo uses it over TMDB's runtime for titles the
-- linked Matro holds. Needs 20261202120000_app_links.sql first.
-- Additive and idempotent: one nullable column, and link_set_library replaced with the same
-- signature, owner and grants. Items without `minutes` are stored exactly as before.

begin;

alter table public.app_link_library add column if not exists minutes integer;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'app_link_library_minutes_check') then
    alter table public.app_link_library
      add constraint app_link_library_minutes_check check (minutes between 1 and 1440);
  end if;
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
                    or coalesce(i ->> 'type', '') not in ('movie', 'tv')
                    or (i ? 'minutes' and jsonb_typeof(i -> 'minutes') <> 'null'
                        and (jsonb_typeof(i -> 'minutes') <> 'number'
                             or (i ->> 'minutes') !~ '^[1-9][0-9]{0,3}$'
                             or (i ->> 'minutes')::integer > 1440))) then
    raise exception 'invalid_input';
  end if;

  delete from public.app_link_library where link_id = l.id;
  -- one row per title; a title sent twice keeps the longer length it was given
  insert into public.app_link_library (link_id, tmdb_id, type, minutes)
  select l.id, (i ->> 'tmdb_id')::integer, i ->> 'type', max((i ->> 'minutes')::integer)
    from jsonb_array_elements(p_items) i
   group by (i ->> 'tmdb_id')::integer, i ->> 'type';
  get diagnostics v_count = row_count;
  return jsonb_build_object('count', v_count);
end $$;

commit;
