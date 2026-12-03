import { describe, expect, it } from 'vitest';

import { fromMovie } from './editForm';
import { foldSaved, planSave, rebaseOnLive } from './titleSave';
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

describe('rebaseOnLive', () => {
  const T0 = '2026-11-01T10:00:00.000Z';
  const A = '2026-12-01T10:00:00.000Z';
  const B = '2026-12-02T10:00:00.000Z';
  const show = {
    ...movie, type: 'tv', inWatchlist: false, inProgress: true, numberOfEpisodes: 10,
    episodeWatchDates: { s1e1: [T0] }, episodesWatched: { s1e1: true },
  } as unknown as Movie;
  const loaded = fromMovie(show);
  // the expired save logged s1e2 (A) and a note; after it, s1e3 (B) was logged
  const expired = { ...loaded, notes: 'first', episodeWatchDates: { ...loaded.episodeWatchDates, s1e2: [A] }, episodesWatched: { ...loaded.episodesWatched, s1e2: true } };
  const current = { ...expired, episodeWatchDates: { ...expired.episodeWatchDates, s1e3: [B] }, episodesWatched: { ...expired.episodesWatched, s1e3: true } };

  it('expired save landed: only the later stamp is new against the live row', () => {
    const live = { ...show, notes: 'first', episodeWatchDates: { s1e1: [T0], s1e2: [A] }, episodesWatched: { s1e1: true, s1e2: true } } as Movie;
    const { form, base } = rebaseOnLive(expired, current, live);
    expect(base.episodeWatchDates).toEqual({ s1e1: [T0], s1e2: [A] });
    expect(form.episodeWatchDates).toEqual({ s1e1: [T0], s1e2: [A], s1e3: [B] });
    expect(planSave(base, form, live, NOW)).toMatchObject({ send: true, patch: { episodes: { s1e3: { add: [B] } } } });
  });

  it('expired save never landed: its changes are not re-sent, the later ones are', () => {
    const { form, base } = rebaseOnLive(expired, current, show);
    expect(form.episodeWatchDates).toEqual({ s1e1: [T0], s1e3: [B] });
    expect(form.notes).toBe(base.notes);
    const plan = planSave(base, form, show, NOW);
    expect(plan).toMatchObject({ send: true, patch: { episodes: { s1e3: { add: [B] } } } });
    expect(plan.send && plan.patch?.episodes?.s1e2).toBeUndefined();
  });

  it('a field changed back after the expired save is sent back', () => {
    const live = { ...show, notes: 'first' } as Movie;
    const reverted = { ...expired, notes: '' };
    const { form, base } = rebaseOnLive(expired, reverted, live);
    expect(base.notes).toBe('first');
    expect(form.notes).toBe('');
  });

  it("Matro's changes on the live row are kept, and a later watch moves the count by one", () => {
    const film = { ...movie, watched: true, inWatchlist: false, timesWatched: 1, watchDates: [T0] } as Movie;
    const f0 = fromMovie(film);
    const exp = { ...f0, notes: 'x' };
    const cur = { ...exp, status: { ...exp.status, timesWatched: 2 }, watchDates: [T0, B] };
    // meanwhile Matro logged a watch (A) and rated the story
    const live = { ...film, timesWatched: 2, watchDates: [T0, A], ratings: { overall: 0, story: 4 } } as Movie;
    const { form } = rebaseOnLive(exp, cur, live);
    expect(form.ratings.story).toBe(4);
    expect(form.status.timesWatched).toBe(3);
    expect(form.watchDates).toEqual([T0, A, B]);
  });
});
