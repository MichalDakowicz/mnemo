import { describe, expect, it } from 'vitest';

import type { Movie } from '@/types/movie';

import { withMatroRuntimes } from './matroRuntime';

const title = (tmdbId: number | null, type: 'movie' | 'tv', runtime: number) => ({ id: `${type}${tmdbId}`, tmdbId, type, runtime }) as Movie;

describe('withMatroRuntimes', () => {
  it('uses the Matro length over TMDB, per type, longest of several links', () => {
    const movies = [title(1, 'tv', 0), title(1, 'movie', 100), title(2, 'tv', 30), title(null, 'tv', 0)];
    const out = withMatroRuntimes(movies, [
      { tmdb_id: 1, type: 'tv', minutes: 42 },
      { tmdb_id: 1, type: 'tv', minutes: 44 },
      { tmdb_id: 2, type: 'tv', minutes: null },
    ]);
    expect(out.map((m) => m.runtime)).toEqual([44, 100, 30, 0]);
    expect(out[1]).toBe(movies[1]);
    expect(out[2]).toBe(movies[2]);
  });

  it('hands back the same array when Matro knows no lengths', () => {
    const movies = [title(1, 'tv', 0)];
    expect(withMatroRuntimes(movies, [])).toBe(movies);
    expect(withMatroRuntimes(movies, [{ tmdb_id: 1, type: 'tv', minutes: null }])).toBe(movies);
  });
});
