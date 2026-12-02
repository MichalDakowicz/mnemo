// The title form's JSON edits at edit granularity, for movie_patch_json (supabase/migrations,
// app_links): one season's ratings, one episode key, the stamps added to or dropped from a
// film's log. The database merges them into the row as it is at write time, so whatever
// arrived from Matro meanwhile - another season's score, another episode - survives.

import type { Movie } from '@/types/movie';

export type MoviePatch = {
  ratings?: { set?: Record<string, number | null>; seasons?: Record<string, object | null> };
  episode_watch_dates?: Record<string, string[] | null>;
  episodes_watched?: Record<string, true | null>;
  watch_dates?: { add?: string[]; remove?: string[] };
};

/** Columns the patch carries; a save sends them through movie_patch_json, never whole. */
export const PATCHED_COLUMNS = ['ratings', 'episode_watch_dates', 'episodes_watched', 'watch_dates'] as const;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function changedKeys<T>(before: Record<string, T> | undefined, after: Record<string, T> | undefined): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...keys].filter((k) => !same(before?.[k], after?.[k]));
}

/** Stamps in `a` that `b` lacks, counting repeats (a watch logged twice is two stamps). */
function minus(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((stamp) => {
    const i = left.indexOf(stamp);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
}

/** What changed in the JSON fields between two save payloads, or null when nothing did. */
export function moviePatch(prior: Partial<Movie>, next: Partial<Movie>): MoviePatch | null {
  const patch: MoviePatch = {};

  if (!same(prior.ratings, next.ratings)) {
    const { seasons: beforeSeasons, ...before } = (prior.ratings ?? {}) as Record<string, unknown>;
    const { seasons: afterSeasons, ...after } = (next.ratings ?? {}) as Record<string, unknown>;
    const ratings: NonNullable<MoviePatch['ratings']> = {};
    for (const k of changedKeys(before, after)) {
      (ratings.set ??= {})[k] = typeof after[k] === 'number' ? (after[k] as number) : null;
    }
    const bs = beforeSeasons as Record<string, object> | undefined;
    const as = afterSeasons as Record<string, object> | undefined;
    for (const k of changedKeys(bs, as)) (ratings.seasons ??= {})[k] = as?.[k] ?? null;
    if (ratings.set || ratings.seasons) patch.ratings = ratings;
  }

  const beforeLog = prior.episodeWatchDates as Record<string, string[]> | undefined;
  const afterLog = next.episodeWatchDates as Record<string, string[]> | undefined;
  for (const k of changedKeys(beforeLog, afterLog)) {
    (patch.episode_watch_dates ??= {})[k] = afterLog?.[k]?.length ? afterLog[k] : null;
  }

  for (const k of changedKeys(prior.episodesWatched, next.episodesWatched)) {
    (patch.episodes_watched ??= {})[k] = next.episodesWatched?.[k] ? true : null;
  }

  const add = minus(next.watchDates ?? [], prior.watchDates ?? []);
  const remove = minus(prior.watchDates ?? [], next.watchDates ?? []);
  if (add.length || remove.length) {
    patch.watch_dates = {};
    if (add.length) patch.watch_dates.add = add;
    if (remove.length) patch.watch_dates.remove = remove;
  }

  return Object.keys(patch).length > 0 ? patch : null;
}
