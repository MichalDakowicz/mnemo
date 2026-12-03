import { useMovies } from '@/hooks/useMovies';
import {
  absorbUndatedWatches,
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
import { pickStatus, type StatusKey } from '@/lib/titleStatus';
import type { Movie } from '@/types/movie';

import { useTitleSave } from './useTitleSave';

export type { SaveState } from './useTitleSave';

type RatingKey = 'overall' | 'story' | 'acting' | 'ending' | 'enjoyment';

const episodeKey = (season: number, n: number) => `s${season}e${n}`;
const EMPTY_SEASON: SeasonRating = { overall: 0, story: 0, acting: 0, ending: 0, enjoyment: 0 };

/**
 * The edit form of Radar's detail screen (useEditMovieForm), minus the save button: each
 * action commits a change to the form, which useTitleSave writes (debounced, only what changed).
 */
export function useTitleForm(movie: Movie | null) {
  const { removeMovie } = useMovies();
  const save = useTitleSave(movie);
  const { form, commit } = save;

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
    if (!movie) return;
    save.settle();
    await removeMovie(movie.id);
  };

  return {
    form,
    saveState: save.saveState,
    saveMessage: save.saveMessage,
    mayHaveSaved: save.mayHaveSaved,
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
    retrySave: save.retrySave,
    discardChanges: save.discardChanges,
  };
}

export type TitleForm = ReturnType<typeof useTitleForm>;
