// Two rows for one title. The library has no unique key on (user, tmdb id,
// type) - an add that raced the cached "already added" check, or an import run
// twice, lands a second row - and once there are two, half your watches live on
// one and half on the other.
//
// Pure: the settings tool decides *what* to write, this decides *what should be
// written*. Manual rows (no tmdbId) are never touched; there is nothing to match
// them on but a title, and two titles that read alike can be different films.

import { mergeEpisodeMirror, normalizeEpisodeWatchDates, watchedEpisodeCount } from '@/lib/episodes';
import { latestWatch, normalizeWatchDates } from '@/lib/watchDates';
import type { Movie } from '@/types/movie';

export type DuplicateGroup = {
  /** The row that survives, already carrying the merged watch history. */
  keep: Movie;
  /** Fields to write onto it, empty when the keeper already had everything. */
  patch: Partial<Movie>;
  /** The rows to delete once the patch lands. */
  remove: Movie[];
};

function ticked(movie: Movie): number {
  return watchedEpisodeCount(movie);
}

/**
 * How much of *your* history a row carries. The richest row wins the group, so
 * the copy you actually rated and tracked is the one that stays - the merge
 * below only has to fill its gaps.
 */
function weight(movie: Movie): number {
  return (
    (movie.watched ? 8 : 0) +
    (movie.inProgress ? 4 : 0) +
    (movie.ratings?.overall ? 2 : 0) +
    (movie.notes ? 1 : 0) +
    Math.min(ticked(movie), 999) / 1000 +
    Math.min(movie.timesWatched ?? 0, 99) / 100
  );
}


function mergePatch(keep: Movie, others: Movie[]): Partial<Movie> {
  const patch: Partial<Movie> = {};
  const all = [keep, ...others];

  // Episode stamps are unioned rather than picked: watching seasons 1-2 on one
  // row and 3 on the other is exactly how a duplicate splits a show, and the
  // same episode logged on both rows on different days is two real watches.
  const mergedLog = normalizeEpisodeWatchDates(keep.episodeWatchDates);
  let episodesChanged = false;
  for (const other of others) {
    for (const [key, stamps] of Object.entries(normalizeEpisodeWatchDates(other.episodeWatchDates))) {
      const union = [...new Set([...(mergedLog[key] ?? []), ...stamps])].sort(
        (a, b) => Date.parse(a) - Date.parse(b),
      );
      if (union.length !== (mergedLog[key]?.length ?? 0)) {
        mergedLog[key] = union;
        episodesChanged = true;
      }
    }
  }
  // Legacy rows carry a tick with no date; unioning the mirrors too keeps those
  // episodes watched instead of dropping them with the row they lived on.
  const ticks: Record<string, boolean> = {};
  for (const m of all) Object.assign(ticks, mergeEpisodeMirror(m.episodesWatched, {}));
  const mirror = mergeEpisodeMirror(ticks, mergedLog);
  if (episodesChanged || Object.keys(mirror).length !== Object.keys(keep.episodesWatched ?? {}).length) {
    patch.episodeWatchDates = mergedLog;
    patch.episodesWatched = mirror;
  }

  const watched = all.some((m) => m.watched);
  if (watched !== keep.watched) {
    patch.watched = true;
    patch.inWatchlist = false;
    patch.inProgress = false;
    patch.status = 'Completed';
  }

  // Both copies were watched, so both logs are real: the merge is their union,
  // and completedAt follows it the way it always does - the latest stamp in it
  // (lib/watchDates). A copy with no log at all still contributes its one date,
  // which is what normalizeWatchDates reads it as.
  const watchDates = [...new Set(all.flatMap((m) => normalizeWatchDates(m.watchDates, m.completedAt)))].sort(
    (a, b) => Date.parse(a) - Date.parse(b),
  );
  const kept = normalizeWatchDates(keep.watchDates, keep.completedAt);
  if (watchDates.length !== kept.length || watchDates.some((stamp, i) => stamp !== kept[i])) {
    patch.watchDates = watchDates;
  }
  const completedAt = latestWatch(watchDates);
  if (completedAt !== keep.completedAt) patch.completedAt = completedAt;

  // The highest of the copies, for shows too: the merge is not an edit, and the
  // next save through the edit screen re-derives a series' count from the log
  // this just unioned. Never below the dated watches on file, though - a count
  // short of its own dates would read the difference back as undated.
  const timesWatched = Math.max(...all.map((m) => m.timesWatched ?? 0), watchDates.length);
  if (timesWatched !== keep.timesWatched) patch.timesWatched = timesWatched;

  if (!keep.ratings?.overall) {
    const rated = others.find((m) => m.ratings?.overall);
    if (rated) patch.ratings = rated.ratings;
  }

  if (!keep.notes) {
    const noted = others.find((m) => m.notes);
    if (noted) patch.notes = noted.notes;
  }

  return patch;
}

/**
 * Every title held more than once, newest-and-richest row first. A group only
 * forms on an exact TMDB id *and* type match: The Hitcher (1986) and The Hitcher
 * (2007) share a title and nothing else, and remakes must not be merged away.
 */
export function findDuplicates(movies: Movie[]): DuplicateGroup[] {
  const byKey = new Map<string, Movie[]>();

  for (const movie of movies) {
    if (movie.tmdbId == null) continue;
    const key = `${movie.tmdbId}:${movie.type}`;
    const bucket = byKey.get(key);
    if (bucket) bucket.push(movie);
    else byKey.set(key, [movie]);
  }

  const groups: DuplicateGroup[] = [];
  for (const rows of byKey.values()) {
    if (rows.length < 2) continue;
    // Ties fall back to the older row: it is the one your friends' activity and
    // any shared link already point at.
    const sorted = [...rows].sort(
      (a, b) => weight(b) - weight(a) || Date.parse(a.addedAt || '') - Date.parse(b.addedAt || '') || a.id.localeCompare(b.id),
    );
    const [keep, ...remove] = sorted;
    groups.push({ keep, patch: mergePatch(keep, remove), remove });
  }

  return groups.sort((a, b) => a.keep.title.localeCompare(b.keep.title));
}

/** How many rows would disappear if every group were merged. */
export function duplicateRowCount(groups: DuplicateGroup[]): number {
  return groups.reduce((total, group) => total + group.remove.length, 0);
}

/**
 * "Your" row for a title when the library holds it more than once: the oldest (added
 * first, then lowest id), the same row the Matro link reads and writes.
 */
export function ownedRow(movies: Movie[], type: Movie['type'], tmdbId: number): Movie | null {
  let best: Movie | null = null;
  for (const m of movies) {
    if (m.type !== type || m.tmdbId !== tmdbId) continue;
    if (!best || m.addedAt < best.addedAt || (m.addedAt === best.addedAt && m.id < best.id)) best = m;
  }
  return best;
}
