import { useCallback, useEffect, useRef, useState } from 'react';

import { useMovies } from '@/hooks/useMovies';
import {
  absorbUndatedWatches,
  changedPayload,
  fromMovie,
  recalcOverall,
  recalcSeasonsAverage,
  undatedChange,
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
import {
  saveFailureReason,
  saveMayHaveLanded,
  serialSaver,
  writeAttempts,
  type SaveAttempt,
  type SaveOutcome,
} from '@/lib/serialSave';
import { pickStatus, type StatusKey } from '@/lib/titleStatus';
import { keepDraft, sameEdit, takeDraft, unsavedEdits as unsaved, unsavedEpoch, type UnsavedEdit } from '@/lib/unsavedEdits';
import type { Movie } from '@/types/movie';

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

type RatingKey = 'overall' | 'story' | 'acting' | 'ending' | 'enjoyment';

const SAVE_DELAY_MS = 700;
const episodeKey = (season: number, n: number) => `s${season}e${n}`;
const EMPTY_SEASON: SeasonRating = { overall: 0, story: 0, acting: 0, ending: 0, enjoyment: 0 };
const EXPIRED_DROPPED = 'An earlier save never got an answer and has expired. This is the title as saved.';
const EXPIRED_HELD =
  'An earlier save never got an answer and has expired: it may or may not have landed. Retry sends your changes, Discard shows the title as saved.';
const RELOAD_FAILED = 'Could not load the saved title. Try again when online.';

/**
 * The edit form of Radar's detail screen (useEditMovieForm), minus the save button:
 * every change updates the form at once and is written, debounced: the fields of Radar's
 * Save payload (lib/editForm.buildMoviePayload) that this edit changed, nothing else.
 */
export function useTitleForm(movie: Movie | null) {
  const { updateMovie, removeMovie, reloadMovie } = useMovies();
  const [form, setForm] = useState<EditForm | null>(null);
  // The form as loaded or last saved: a save sends only what differs from it (changedPayload).
  const [base, setBase] = useState<EditForm | null>(null);
  const [initFor, setInitFor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  // the failed save may have landed: discarding must say so and reload the server's copy
  const [mayHaveSaved, setMayHaveSaved] = useState(false);

  // Initialise once per title: later cache refreshes (realtime, our own writes) must not
  // clobber what is being typed.
  if (movie && initFor !== movie.id) {
    setInitFor(movie.id);
    const loaded = fromMovie(movie);
    const { draft, expired } = takeDraft(movie.id); // unsavedEdits: failed edits, kept for a reopen
    setForm(draft?.form ?? loaded);
    setBase(draft?.base ?? loaded);
    // another row: an older row's save state is not this one's
    setSaveState(expired ? 'error' : 'idle');
    setSaveError(expired ? (draft ? EXPIRED_HELD : EXPIRED_DROPPED) : null);
    setMayHaveSaved(false);
  } else if (!movie && initFor) {
    setInitFor(null);
    setForm(null);
    setBase(null);
  }

  // The refs are what writes read, and are ahead of state: commit and a finished write set them
  // at once (a write can run before the next render's effects). They take state over only when
  // a title is (re)loaded.
  const formRef = useRef(form);
  const baseRef = useRef(base);
  const refsFor = useRef(initFor);
  const movieRef = useRef(movie);
  const updateRef = useRef(updateMovie);
  const reloadRef = useRef(reloadMovie);
  const lastAttempt = useRef<SaveAttempt<EditForm> | null>(null);
  const syncRefs = () => {
    if (refsFor.current === initFor) return;
    refsFor.current = initFor;
    formRef.current = form;
    baseRef.current = base;
    lastAttempt.current = (initFor && unsaved.get(initFor)?.attempt) || null;
  };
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

  /**
   * One write: what changed since the last save, JSON edits merged server-side (movie_save).
   * An unanswered save goes out again first, unchanged (writeAttempts), then what came after it.
   */
  const write = async (): Promise<SaveOutcome> => {
    const m = movieRef.current;
    const form0 = formRef.current;
    if (!form0 || !m) return 'done';
    // The page may move on to another row (this one deleted as a duplicate) meanwhile: then
    // what is left of this write belongs to `m` alone and must not touch the new row's form.
    const stillHere = () => movieRef.current?.id === m.id;
    const epoch0 = unsavedEpoch(); // a sign-out meanwhile clears drafts; this write must not restore one
    const keep = (edit: UnsavedEdit) => keepDraft(m.id, edit, epoch0);
    let lastBase = baseRef.current ?? form0;
    let sending: SaveAttempt<EditForm> | null = null;
    const settled = (state: SaveState) => {
      setSaveState(state);
      setSaveError(null);
      setMayHaveSaved(false);
    };

    const send = async (attempt: SaveAttempt<EditForm>) => {
      const { form: f, base: b } = attempt;
      const result = changedPayload(b, f, m, attempt.now);
      const fields = undatedChange(b, f);
      // Radar's Save deletes a film left with no status; a click-to-save page must never do that.
      if (result.remove || (Object.keys(result.updates).length === 0 && !fields)) {
        unsaved.delete(m.id); // nothing left to write: a reopen must not bring an old edit back
        if (stillHere()) settled(result.remove ? 'idle' : 'saved');
        return;
      }
      const u = result.updates;
      // Only moves that mean something to friends go to the activity feed, as one entry each.
      const moved = (key: 'watched' | 'inProgress' | 'inWatchlist') => key in u && u[key] !== m[key];
      const meaningful =
        moved('watched') ||
        moved('inProgress') ||
        moved('inWatchlist') ||
        ('ratings' in u && (u.ratings?.overall ?? 0) !== (m.ratings.overall ?? 0));
      if (stillHere()) setSaveState('saving');
      sending = attempt;
      await updateRef.current(m.id, u, { silent: !meaningful, save: { id: attempt.id, ops: result.patch, fields } });
      sending = null;
      unsaved.delete(m.id);
      // The dates this save made up (a new watch, a finish) are now real: fold them into the
      // form and the base, so the next save neither re-stamps nor re-sends them.
      const saved: EditForm = {
        ...f,
        watchDates: u.watchDates ?? f.watchDates,
        completedAt: 'completedAt' in u ? (u.completedAt ?? null) : f.completedAt,
      };
      lastBase = saved;
      const fold = (cur: EditForm | null) =>
        cur && cur.watchDates === f.watchDates ? { ...cur, watchDates: saved.watchDates, completedAt: saved.completedAt } : cur;
      if (!stillHere()) {
        // a replay that landed after the page moved on: what was edited after it is still owed
        if (f !== form0) keep({ form: fold(form0) ?? form0, base: saved, attempt: null });
        return;
      }
      baseRef.current = saved;
      setBase(saved);
      formRef.current = fold(formRef.current);
      setForm(fold);
      settled('saved');
    };

    try {
      const expired = await writeAttempts(
        lastAttempt,
        m.id,
        () => (stillHere() && formRef.current ? { form: formRef.current, base: baseRef.current ?? formRef.current } : null),
        send,
      );
      if (expired && stillHere()) return await onExpired(m, expired);
    } catch (error) {
      // Only a save that may have landed is replayed; one that never committed is not.
      const attempt: SaveAttempt<EditForm> | null = sending && saveMayHaveLanded(error) ? sending : null;
      if (!attempt && lastAttempt.current === sending) lastAttempt.current = null;
      // signed out: the drafts were cleared with the session and stay cleared
      const signedOut = error instanceof Error && error.message === 'not_authenticated';
      if (!stillHere()) {
        if (!signedOut) keep({ form: form0, base: lastBase, attempt });
        return 'done'; // the queue moves on to the row the page shows now
      }
      if (!signedOut) keep({ form: formRef.current ?? form0, base: baseRef.current ?? lastBase, attempt });
      setSaveError(`Could not save: ${saveFailureReason(error)}.`);
      setMayHaveSaved(!!attempt);
      setSaveState('error');
      return 'error';
    }
    return 'done';
  };

  /**
   * A pending save too old to replay was dropped unsent (writeAttempts). Never the edits made
   * after it: those are kept, held for Retry or Discard; with none, the page shows the saved title.
   */
  const onExpired = async (m: Movie, expired: SaveAttempt<EditForm>): Promise<SaveOutcome> => {
    const f = formRef.current;
    if (!f || sameEdit(f, expired.form)) {
      await showSaved(m, EXPIRED_DROPPED);
      return 'done';
    }
    keepDraft(m.id, { form: f, base: baseRef.current ?? f, attempt: null, held: true }, unsavedEpoch());
    void reloadRef.current(m.id).catch(() => {}); // the library shows the server's copy meanwhile
    setSaveError(EXPIRED_HELD);
    setMayHaveSaved(false);
    setSaveState('error');
    return 'error';
  };

  /**
   * Reloads title `m` from the server and shows it with nothing pending (the draft and any owed
   * save dropped). Offline it changes nothing and stays in error. `notice` explains why, if set.
   */
  const showSaved = async (m: Movie, notice: string | null) => {
    let live: Movie | null;
    try {
      live = await reloadRef.current(m.id);
    } catch {
      setSaveError(RELOAD_FAILED);
      setSaveState('error');
      return;
    }
    if (movieRef.current?.id !== m.id) return;
    unsaved.delete(m.id);
    if (lastAttempt.current?.key === m.id) lastAttempt.current = null;
    saver.settle();
    setMayHaveSaved(false);
    setSaveError(notice);
    setSaveState(notice ? 'error' : 'idle');
    if (!live) return; // gone: the page closes with the row
    const loaded = fromMovie(live);
    formRef.current = loaded;
    baseRef.current = loaded;
    setForm(loaded);
    setBase(loaded);
  };

  useEffect(() => {
    syncRefs();
    movieRef.current = movie;
    updateRef.current = updateMovie;
    reloadRef.current = reloadMovie;
    setWrite(write);
  });

  const flush = useCallback(() => saver.flush(), [saver]);

  /** Drops what could not be saved (and any save still owed) and shows the title as the server has it. */
  const discardChanges = () => {
    if (movieRef.current) void showSaved(movieRef.current, null);
  };

  // Reopened with edits whose save had failed: queue them again (held ones wait for Retry).
  useEffect(() => {
    const draft = initFor ? unsaved.get(initFor) : undefined;
    if (draft && !draft.held) {
      saver.touch();
      void flush();
    }
  }, [initFor, saver, flush]);

  useEffect(() => {
    if (revision === 0) return;
    const t = window.setTimeout(() => void flush(), SAVE_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [revision, flush]);
  // Leaving the page writes whatever is still waiting.
  useEffect(() => () => void flush(), [flush]);

  const commit = (fn: (f: EditForm) => EditForm) => {
    syncRefs();
    if (!formRef.current) return;
    const next = fn(formRef.current);
    formRef.current = next; // before touch: a write already in flight loops and must see this edit
    setForm(next);
    saver.touch();
    setRevision((r) => r + 1);
  };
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
    saveError,
    mayHaveSaved,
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
    // touch first: a held draft reopened with no edit has nothing marked pending yet
    retrySave: () => {
      saver.touch();
      void flush();
    },
    discardChanges,
  };
}

export type TitleForm = ReturnType<typeof useTitleForm>;
