import { describe, expect, it } from 'vitest';

import { moviePatch } from './moviePatch';

const T1 = '2026-08-01T20:00:00.000Z';
const T2 = '2026-08-13T21:00:00.000Z';

describe('moviePatch', () => {
  it('is null when no JSON field changed', () => {
    const p = { ratings: { overall: 4 }, episodeWatchDates: { s1e1: [T1] }, episodesWatched: { s1e1: true }, watchDates: [T1] };
    expect(moviePatch(p, { ...p })).toBeNull();
  });

  it('sends only the changed field of the changed season', () => {
    const s1 = { overall: 3, story: 0, acting: 0, ending: 0, enjoyment: 0 };
    const s2 = { overall: 4, story: 0, acting: 0, ending: 0, enjoyment: 0 };
    const patch = moviePatch(
      { ratings: { overall: 4, seasons: { 1: s1, 2: s2 } } },
      { ratings: { overall: 4, seasons: { 1: { ...s1, story: 4.5 }, 2: s2 } } },
    );
    expect(patch).toEqual({ ratings: { seasons: { 1: { story: 4.5 } } } });
  });

  it('sends changed top-level scores and nulls for removed ones', () => {
    expect(moviePatch({ ratings: { overall: 4, story: 3 } }, { ratings: { overall: 4.5 } })).toEqual({
      ratings: { set: { story: null, overall: 4.5 } },
    });
  });

  it('sends episode stamps one by one, and the mirror per key', () => {
    const patch = moviePatch(
      { episodeWatchDates: { s1e1: [T1], s1e2: [T1] }, episodesWatched: { s1e1: true, s1e2: true } },
      { episodeWatchDates: { s1e1: [T1], s1e3: [T2] }, episodesWatched: { s1e1: true, s1e3: true } },
    );
    expect(patch).toEqual({
      episodes: { s1e2: { remove: [T1] }, s1e3: { add: [T2] } },
      episodes_watched: { s1e2: null, s1e3: true },
    });
  });

  it('sends a film log as stamps added and removed, repeats counted', () => {
    expect(moviePatch({ watchDates: [T1, T1] }, { watchDates: [T1, T2] })).toEqual({
      watch_dates: { add: [T2], remove: [T1] },
    });
  });
});

describe('moviePatch, removed season', () => {
  it('sends null for a season that disappeared', () => {
    expect(moviePatch({ ratings: { seasons: { 2: { overall: 3 } } } }, { ratings: { seasons: {} } })).toEqual({
      ratings: { seasons: { 2: null } },
    });
  });
});

describe('moviePatch, first score on a season', () => {
  it('sends only the field rated, not zeros over the rest', () => {
    const before = { ratings: { overall: 0, seasons: {} } };
    const after = { ratings: { overall: 0, seasons: { 3: { overall: 0, story: 4, acting: 0, ending: 0, enjoyment: 0 } } } };
    expect(moviePatch(before, after)).toEqual({ ratings: { seasons: { 3: { story: 4 } } } });
  });
});
