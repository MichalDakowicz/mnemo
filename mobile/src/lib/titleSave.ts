// The title page's save, as plain functions: what one attempt sends, and how its made-up
// dates fold back into the form (features/title/useTitleSave runs them).

import { changedPayload, fromMovie, undatedChange, type EditForm } from '@/lib/editForm';
import type { MoviePatch } from '@/lib/moviePatch';
import type { Movie } from '@/types/movie';

export type SavePlan =
  | { send: false; remove: boolean }
  | {
      send: true;
      updates: Partial<Movie>;
      patch: MoviePatch | null;
      fields?: { undated_watches: number };
      /** a move friends see in the activity feed (watched, in progress, watchlist, overall score) */
      meaningful: boolean;
    };

/**
 * What writing `form` over `base` on `movie` sends, its synthetic dates stamped `now`. Nothing
 * when nothing changed, and never a removal: Radar's Save deletes a film left with no status,
 * a click-to-save page must not.
 */
export function planSave(base: EditForm, form: EditForm, movie: Movie, now: string): SavePlan {
  const result = changedPayload(base, form, movie, now);
  if (result.remove) return { send: false, remove: true };
  const fields = undatedChange(base, form);
  const u = result.updates;
  if (Object.keys(u).length === 0 && !fields) return { send: false, remove: false };
  const moved = (key: 'watched' | 'inProgress' | 'inWatchlist') => key in u && u[key] !== movie[key];
  const meaningful =
    moved('watched') ||
    moved('inProgress') ||
    moved('inWatchlist') ||
    ('ratings' in u && (u.ratings?.overall ?? 0) !== (movie.ratings.overall ?? 0));
  return { send: true, updates: u, patch: result.patch, fields, meaningful };
}

/**
 * After `form` was saved with `updates`: the dates it made up (a new watch, a finish) are real
 * now. `saved` is the new base; `fold` carries them into a later form built on the same log,
 * so the next save neither re-stamps nor re-sends them.
 */
export function foldSaved(form: EditForm, updates: Partial<Movie>) {
  const saved: EditForm = {
    ...form,
    watchDates: updates.watchDates ?? form.watchDates,
    completedAt: 'completedAt' in updates ? (updates.completedAt ?? null) : form.completedAt,
  };
  const fold = (cur: EditForm): EditForm =>
    cur.watchDates === form.watchDates ? { ...cur, watchDates: saved.watchDates, completedAt: saved.completedAt } : cur;
  return { saved, fold };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
// Counts a later edit moves by a step (another watch), not to a value.
const COUNTERS = new Set(['timesWatched', 'undatedWatches']);

/** Entries of `a` that `b` lacks, counting repeats. */
function minus(a: string[], b: string[]): string[] {
  const left = [...b];
  return a.filter((x) => {
    const i = left.indexOf(x);
    if (i < 0) return true;
    left.splice(i, 1);
    return false;
  });
}

/** `live`, with what changed from `before` to `after` applied: field by field, logs entry by entry. */
function carry(before: unknown, after: unknown, live: unknown, key = ''): unknown {
  if (same(before, after)) return live;
  if (COUNTERS.has(key) && typeof before === 'number' && typeof after === 'number' && typeof live === 'number') {
    return Math.max(0, live + after - before);
  }
  if (isMap(after) && (before === undefined || isMap(before)) && (live === undefined || isMap(live))) {
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after), ...Object.keys(live ?? {})])) {
      const v = carry(before?.[k], after[k], live?.[k], k);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (isStrings(after) && (before === undefined || isStrings(before)) && (live === undefined || isStrings(live))) {
    const kept = minus(live ?? [], minus(before ?? [], after));
    return [...kept, ...minus(minus(after, before ?? []), kept)]; // nothing already there is added twice
  }
  return after;
}

/**
 * The edits made after an expired save (`expired`: the form it sent; `current`: the form now),
 * rebased on the title as the server has it. The expired save's own changes are not sent
 * again, landed or not: `base` is the live row, and `form` is the live row with only the later
 * edits applied - a field changed (or changed back) after it takes its new value, a watch or
 * stamp added or removed after it is added to or removed from the live log, a count moves by
 * the same step. Everything else, Matro's changes included, is the live row's.
 */
export function rebaseOnLive(expired: EditForm, current: EditForm, live: Movie): { form: EditForm; base: EditForm } {
  const base = fromMovie(live);
  return { form: carry(expired, current, base) as EditForm, base };
}
