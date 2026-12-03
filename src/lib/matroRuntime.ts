import type { MediaType, Movie } from '@/types/movie';

/** One row of app_link_library as the runtime override reads it: Matro's length in minutes. */
export type MatroRuntimeRow = { tmdb_id: number; type: MediaType; minutes: number | null };

/**
 * Titles a linked Matro holds run as long as its files say (a film, or a show's typical episode):
 * that beats TMDB's figure, which is often missing for shows. Unchanged titles keep their object,
 * and no rows hand back the same array.
 */
export function withMatroRuntimes(movies: Movie[], rows: MatroRuntimeRow[]): Movie[] {
  const minutes = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.type}:${r.tmdb_id}`;
    if (r.minutes && r.minutes > 0 && r.minutes > (minutes.get(key) ?? 0)) minutes.set(key, r.minutes);
  }
  if (!minutes.size) return movies;
  return movies.map((m) => {
    const runtime = m.tmdbId == null ? undefined : minutes.get(`${m.type}:${m.tmdbId}`);
    return runtime && runtime !== m.runtime ? { ...m, runtime } : m;
  });
}
