// The title page's save, as plain functions: what one attempt sends, and how its made-up
// dates fold back into the form (features/title/useTitleSave runs them).

import { changedPayload, undatedChange, type EditForm } from '@/lib/editForm';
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
