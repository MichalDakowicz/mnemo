import { useCallback, useEffect, useRef, useState } from 'react';

import { useMovies } from '@/hooks/useMovies';
import {
  absorbUndatedWatches,
  changedPayload,
  fromMovie,
  recalcOverall,
  recalcSeasonsAverage,
  type EditForm,
  type SeasonRating,
} from '@/lib/editForm';
import {
  clearEpisodeWatches,
  episodeWatchCount,
  logEpisodeWatch,
  showWatchCount,
  unlogEpisodeWatch,
  type EpisodeWatchLog,
} from '@/lib/episodes';
import { serialSaver, type SaveOutcome } from '@/lib/serialSave';
import { pickStatus, type StatusKey } from '@/lib/titleStatus';
import type { Movie } from '@/types/movie';

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';
type RatingKey = 'overall' | 'story' | 'acting' | 'ending' | 'enjoyment';

const SAVE_DELAY_MS = 700;
const episodeKey = (season: number, n: number) => `s${season}e${n}`;
const EMPTY_SEASON: SeasonRating = { overall: 0, story: 0, acting: 0, ending: 0, enjoyment: 0 };

/**
 * The edit form of Radar's detail screen (useEditMovieForm), minus the save button:
 * every change updates the form at once and is written, debounced: the fields of Radar's
 * Save payload (lib/editForm.buildMoviePayload) that this edit changed, nothing else.
 */
export function useTitleForm(movie: Movie | null) {
  const { updateMovie, removeMovie } = useMovies();
  const [form, setForm] = useState<EditForm | null>(null);
  // The form as loaded or last saved: a save sends only what differs from it (changedPayload).
  const [base, setBase] = useState<EditForm | null>(null);
  const [initFor, setInitFor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>('idle');

  // Initialise once per title: later cache refreshes (realtime, our own writes) must not
  // clobber what is being typed.
  if (movie && initFor !== movie.id) {
    setInitFor(movie.id);
    const loaded = fromMovie(movie);
    setForm(loaded);
    setBase(loaded);
  } else if (!movie && initFor) {
    setInitFor(null);
    setForm(null);
    setBase(null);
  }

  const formRef = useRef(form);
  const baseRef = useRef(base);
  const movieRef = useRef(movie);
  const updateRef = useRef(updateMovie);
  // One save at a time per title; edits made while one is out are written right after it.
  // The queue calls whichever `write` the latest render handed it (setWrite, in the effect).
  const [{ saver, setWrite }] = useState(() => {
    let current: () => Promise<SaveOutcome> = async () => 'done';
    return {
      saver: serialSaver(() => current()),
      setWrite: (fn: () => Promise<SaveOutcome>) => {
        current = fn;
      },
    };
  });

  /** One write: what changed since the last save, JSON edits merged server-side (movie_patch_json). */
  const write = async (): Promise<SaveOutcome> => {
    const f = formRef.current;
    const m = movieRef.current;
    if (!f || !m) return 'done';
    const result = changedPayload(baseRef.current ?? f, f, m, new Date().toISOString());
    // Radar's Save deletes a film left with no status; a click-to-save page must never do that.
    if (result.remove) return 'done';
    const u = result.updates;
    if (Object.keys(u).length === 0) {
      setSaveState('saved');
      return 'done';
    }
    // Only moves that mean something to friends go to the activity feed, as one entry each.
    const moved = (key: 'watched' | 'inProgress' | 'inWatchlist') => key in u && u[key] !== m[key];
    const meaningful =
      moved('watched') ||
      moved('inProgress') ||
      moved('inWatchlist') ||
      ('ratings' in u && (u.ratings?.overall ?? 0) !== (m.ratings.overall ?? 0));
    setSaveState('saving');
    try {
      await updateRef.current(m.id, u, { silent: !meaningful, patch: result.patch });
    } catch {
      setSaveState('error');
      return 'error';
    }
    // The dates this save made up (a new watch, a finish) are now real: fold them into the
    // form and the base, so the next save neither re-stamps nor re-sends them.
    const saved: EditForm = {
      ...f,
      watchDates: u.watchDates ?? f.watchDates,
      completedAt: 'completedAt' in u ? (u.completedAt ?? null) : f.completedAt,
    };
    const fold = (cur: EditForm | null) =>
      cur && cur.watchDates === f.watchDates ? { ...cur, watchDates: saved.watchDates, completedAt: saved.completedAt } : cur;
    baseRef.current = saved;
    setBase(saved);
    formRef.current = fold(formRef.current);
    setForm(fold);
    setSaveState('saved');
    return 'done';
  };

  useEffect(() => {
    formRef.current = form;
    baseRef.current = base;
    movieRef.current = movie;
    updateRef.current = updateMovie;
    setWrite(write);
  });

  const flush = useCallback(() => saver.flush(), [saver]);

  useEffect(() => {
    if (revision === 0) return;
    const t = window.setTimeout(() => void flush(), SAVE_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [revision, flush]);
  // Leaving the page writes whatever is still waiting.
  useEffect(() => () => void flush(), [flush]);

  const commit = useCallback(
    (fn: (f: EditForm) => EditForm) => {
      setForm((f) => (f ? fn(f) : f));
      saver.touch();
      setRevision((r) => r + 1);
    },
    [saver],
  );
  const update = (patch: Partial<EditForm>) => commit((f) => ({ ...f, ...patch }));

  const setStatus = (key: StatusKey) => commit((f) => ({ ...f, status: pickStatus(f.status, key) }));

  const setOverall = (overallRating: number) => update({ overallRating });
  const setCategory = (key: 'story' | 'acting' | 'ending' | 'enjoyment', value: number) =>
    commit((f) => ({ ...f, ratings: { ...f.ratings, [key]: value } }));
  const setSeasonRating = (season: number, key: RatingKey, value: number) =>
    commit((f) => ({
      ...f,
      seasonRatings: { ...f.seasonRatings, [season]: { ...(f.seasonRatings[season] ?? EMPTY_SEASON), [key]: value } },
    }));
  const autoOverall = () =>
    commit((f) => {
      const avg = f.type === 'tv' ? recalcSeasonsAverage(f.seasonRatings) : recalcOverall(f.ratings);
      return avg == null ? f : { ...f, overallRating: avg };
    });
  const autoSeason = (season: number) =>
    commit((f) => {
      const s = f.seasonRatings[season];
      const avg = s ? recalcOverall({ story: s.story, acting: s.acting, ending: s.ending, enjoyment: s.enjoyment }) : null;
      return avg == null || !s ? f : { ...f, seasonRatings: { ...f.seasonRatings, [season]: { ...s, overall: avg } } };
    });

  // The log carries the watches and `episodesWatched` mirrors it; both are written together.
  const applyLog = (f: EditForm, log: EpisodeWatchLog, opts: { unwatched?: string[]; absorb?: boolean } = {}): EditForm => {
    const episodesWatched = { ...f.episodesWatched };
    for (const key of opts.unwatched ?? []) delete episodesWatched[key];
    for (const key of Object.keys(log)) episodesWatched[key] = true;
    const undatedWatches =
      opts.absorb === false
        ? f.status.undatedWatches
        : absorbUndatedWatches(
            f.status.undatedWatches,
            showWatchCount(f),
            showWatchCount({ ...f, episodeWatchDates: log, episodesWatched }),
          );
    return { ...f, episodeWatchDates: log, episodesWatched, status: { ...f.status, undatedWatches } };
  };
  const toggleEpisode = (season: number, n: number) =>
    commit((f) => {
      const key = episodeKey(season, n);
      return episodeWatchCount(f, key) > 0
        ? applyLog(f, clearEpisodeWatches(f.episodeWatchDates, key), { unwatched: [key] })
        : applyLog(f, logEpisodeWatch(f.episodeWatchDates, key, new Date().toISOString()));
    });
  const bumpEpisode = (season: number, n: number, delta: number) =>
    commit((f) => {
      const key = episodeKey(season, n);
      if (delta > 0) return applyLog(f, logEpisodeWatch(f.episodeWatchDates, key, new Date().toISOString()));
      return episodeWatchCount(f, key) <= 1
        ? applyLog(f, clearEpisodeWatches(f.episodeWatchDates, key), { unwatched: [key] })
        : applyLog(f, unlogEpisodeWatch(f.episodeWatchDates, key));
    });
  /** Fills the gaps: episodes never watched get one stamp, counts are untouched. */
  const completeSeason = (season: number, numbers: number[]) =>
    commit((f) => {
      const now = new Date().toISOString();
      let log = f.episodeWatchDates;
      for (const n of numbers) {
        if (episodeWatchCount(f, episodeKey(season, n)) === 0) log = logEpisodeWatch(log, episodeKey(season, n), now);
      }
      return applyLog(f, log);
    });
  /** Clears every episode of the season (the design's "Clear season"). */
  const clearSeason = (season: number, numbers: number[]) =>
    commit((f) => {
      let log = f.episodeWatchDates;
      const keys = numbers.map((n) => episodeKey(season, n));
      for (const key of keys) log = clearEpisodeWatches(log, key);
      return applyLog(f, log, { unwatched: keys });
    });
  /** "I watched the season again": +1 on every episode, an extra watch, so it absorbs nothing. */
  const rewatchSeason = (season: number, numbers: number[]) =>
    commit((f) => {
      const now = new Date().toISOString();
      let log = f.episodeWatchDates;
      for (const n of numbers) log = logEpisodeWatch(log, episodeKey(season, n), now);
      return applyLog(f, log, { absorb: false });
    });

  const remove = async () => {
    if (!movieRef.current) return;
    saver.settle();
    await removeMovie(movieRef.current.id);
  };

  return {
    form,
    saveState,
    update,
    commit,
    setStatus,
    setOverall,
    setCategory,
    setSeasonRating,
    autoOverall,
    autoSeason,
    toggleEpisode,
    bumpEpisode,
    completeSeason,
    clearSeason,
    rewatchSeason,
    remove,
    retrySave: () => void flush(),
  };
}

export type TitleForm = ReturnType<typeof useTitleForm>;
