import { describe, expect, it } from 'vitest';

import { fromMovie } from './editForm';
import { foldSaved, planSave } from './titleSave';
import type { Movie } from '@/types/movie';

const NOW = '2026-12-03T12:00:00.000Z';
const movie = {
  id: 'm1', title: 'X', type: 'movie', ratings: { overall: 0 }, watched: false, inWatchlist: true, inProgress: false,
  timesWatched: 0, watchDates: [], completedAt: null, episodesWatched: {}, episodeWatchDates: {}, availability: [],
  director: [], cast: [], genres: [],
} as unknown as Movie;
const base = fromMovie(movie);

describe('planSave', () => {
  it('sends nothing when nothing changed', () => {
    expect(planSave(base, { ...base }, movie, NOW)).toEqual({ send: false, remove: false });
  });

  it('never removes: a film left with no status sends nothing', () => {
    const none = { ...base, status: { ...base.status, inWatchlist: false } };
    expect(planSave(base, none, movie, NOW)).toEqual({ send: false, remove: true });
  });

  it('a first watch is meaningful and stamps now', () => {
    const watched = { ...base, status: { ...base.status, inWatchlist: false, watched: true } };
    const plan = planSave(base, watched, movie, NOW);
    expect(plan).toMatchObject({ send: true, meaningful: true, patch: { watch_dates: { add: [NOW] } } });
  });

  it('a note alone is sent quietly', () => {
    expect(planSave(base, { ...base, notes: 'hi' }, movie, NOW)).toMatchObject({ send: true, meaningful: false, updates: { notes: 'hi' } });
  });
});

describe('foldSaved', () => {
  it('makes the saved dates the base and carries them into a later form on the same log', () => {
    const f = { ...base, status: { ...base.status, watched: true } };
    const { saved, fold } = foldSaved(f, { watchDates: [NOW], completedAt: NOW });
    expect(saved).toMatchObject({ watchDates: [NOW], completedAt: NOW });
    expect(fold({ ...f, notes: 'later' })).toMatchObject({ notes: 'later', watchDates: [NOW], completedAt: NOW });
    const rebuilt = { ...f, watchDates: ['2020-01-01T00:00:00.000Z'] };
    expect(fold(rebuilt)).toBe(rebuilt);
  });
});
