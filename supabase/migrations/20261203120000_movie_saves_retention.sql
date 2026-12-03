-- movie_save ids are kept 30 days instead of 1 (contract: ../MNEMO-LINK.md, "Mnemo's own saves").
-- A title page replays a save that got no answer under the same id for up to 25 days
-- (src/lib/serialSave.ts ATTEMPT_MAX_AGE_MS), so the id must outlive that or a late replay
-- applies twice. Needs 20261202120000_app_links.sql first.
-- Additive and idempotent: replaces only private.app_link_sweep, with the same signature,
-- owner and grants; every other table keeps its 1-day retention exactly as before.

begin;

create or replace function private.app_link_sweep(p_limit integer)
returns void language sql security definer set search_path = '' as $$
  delete from public.app_link_codes where code in (
    select code from public.app_link_codes where expires_at < now() - interval '1 day' limit p_limit);
  delete from private.app_link_approve_failures where user_id in (
    select user_id from private.app_link_approve_failures where window_start < now() - interval '1 day' limit p_limit);
  delete from private.app_link_budget where key in (
    select key from private.app_link_budget where window_start < now() - interval '1 day' limit p_limit);
  delete from private.movie_saves where (movie_id, save_id) in (
    select movie_id, save_id from private.movie_saves where created_at < now() - interval '30 days' limit p_limit);
$$;

revoke all on function private.app_link_sweep(integer) from public, anon, authenticated;

commit;
