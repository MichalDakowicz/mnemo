import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useAuth } from '@/features/auth/AuthProvider';
import { dropMovie, moviesQueryKey, patchMovie, refreshMovie, reloadMovie } from '@/hooks/moviesCache';
import { useMatroRuntimes } from '@/hooks/useMatroRuntimes';
import { withMatroRuntimes } from '@/lib/matroRuntime';
import { PATCHED_COLUMNS, type MoviePatch } from '@/lib/moviePatch';
import { saveError } from '@/lib/serialSave';
import { applyMovieUpdate } from '@/lib/movieUpdate';
import { normalizeMovie, toMovieRow, type MovieRow } from '@/lib/normalizeMovie';
import { stripUndefined } from '@/lib/stripUndefined';
import { supabase } from '@/lib/supabase';
import type { ActivityType, MediaType, Movie } from '@/types/movie';

// Realtime (useMoviesRealtime) and our own writes both patch single rows into this
// list, so a full re-read is only the catch-up after the app was away - the socket
// is not delivering while it is backgrounded.
const LIBRARY_STALE_MS = 5 * 60 * 1000;

async function fetchMovies(userId: string): Promise<Movie[]> {
  const { data, error } = await supabase
    .from('movies')
    .select('*')
    .eq('user_id', userId)
    .order('added_at', { ascending: false });
  if (error) throw error;
  return (data as MovieRow[]).map(normalizeMovie);
}

async function logActivity(
  userId: string,
  movieId: string | null,
  movieTitle: string,
  type: ActivityType,
  details: Record<string, unknown> = {},
) {
  const { error } = await supabase.from('activity').insert(
    stripUndefined({
      user_id: userId,
      movie_id: movieId,
      movie_title: movieTitle,
      type,
      details,
    }),
  );
  if (error) console.error('Failed to log activity', error);
}

export function useMovies() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const queryKey = moviesQueryKey(user?.id);

  const query = useQuery({
    queryKey,
    queryFn: () => fetchMovies(user!.id),
    enabled: !!user,
    staleTime: LIBRARY_STALE_MS,
  });
  const runtimes = useMatroRuntimes();
  // only what is shown: the cache, and so every save, keeps the stored runtime
  const movies = useMemo(() => (query.data ? withMatroRuntimes(query.data, runtimes) : undefined), [query.data, runtimes]);

  const addMovie = async (movieData: Partial<Movie> & { title: string; type: MediaType }) => {
    if (!user) return;

    const row = stripUndefined({
      ...toMovieRow(movieData),
      user_id: user.id,
      title: movieData.title,
      type: movieData.type,
    });
    const { data, error } = await supabase.from('movies').insert(row).select('*').single();
    if (error) throw error;

    // The insert hands the whole row back, so the title is on screen before the
    // activity write - and a second read of it - would have let it in.
    patchMovie(queryClient, user.id, normalizeMovie(data as MovieRow));
    await logActivity(user.id, data.id, movieData.title, 'added', {
      mediaType: movieData.type,
      status: movieData.status ?? 'Watchlist',
    });
  };

  /**
   * `options.save` is the title form's way to write: one movie_save call (one transaction,
   * idempotent per `save.id`) with the plain columns of `updates` plus `save.fields`, and the
   * JSON edits as fine-grained `save.ops` merged into the row as it is now. `updates` still
   * carries the JSON fields whole, for the preview and the activity rules.
   */
  const updateMovie = async (
    movieId: string,
    updates: Partial<Movie>,
    options: { silent?: boolean; save?: { id: string; ops: MoviePatch | null; fields?: Record<string, unknown> } } = {},
  ) => {
    if (!user) {
      // the title form counts a return as saved; signed out, its edit must stay unsaved
      if (options.save) throw new Error('not_authenticated');
      return;
    }

    // From the cache as it is now, not this render's copy: back-to-back saves each roll back to
    // the row the one before them left.
    const currentMovie = queryClient.getQueryData<Movie[]>(queryKey)?.find((m) => m.id === movieId);
    const row: Record<string, unknown> = stripUndefined(toMovieRow(updates));
    if (options.save) for (const column of PATCHED_COLUMNS) delete row[column];

    // Show the change at once and let the write catch up: the list used to move
    // only after the update, the activity insert and a re-read had each come back.
    if (currentMovie) patchMovie(queryClient, user.id, applyMovieUpdate(currentMovie, updates));

    const { error, status } = options.save
      ? await supabase.rpc('movie_save', {
          p_movie_id: movieId,
          p_fields: { ...row, ...options.save.fields },
          p_ops: options.save.ops ?? {},
          p_save_id: options.save.id,
        })
      : await supabase.from('movies').update(row).eq('id', movieId);
    if (error) {
      // The preview was wrong: put the row back at once (a retry diffs against it, and the
      // re-read below may fail offline), then take the server's copy when it comes.
      if (currentMovie) patchMovie(queryClient, user.id, currentMovie);
      void refreshMovie(queryClient, user.id, movieId);
      // the HTTP status tells a request that never reached the database from one that got lost
      throw saveError(error, status);
    }

    if (currentMovie && !options.silent) {
      const details = { mediaType: currentMovie.type };
      let logged = false;

      if (updates.watched === true && !currentMovie.watched) {
        await logActivity(user.id, movieId, currentMovie.title, 'completed', {
          ...details,
          timesWatched: updates.timesWatched ?? 1,
        });
        logged = true;
      }

      if (!logged && updates.inProgress === true && !currentMovie.inProgress) {
        await logActivity(user.id, movieId, currentMovie.title, 'started_watching', details);
        logged = true;
      }

      if (!logged && updates.inWatchlist === true && !currentMovie.inWatchlist) {
        await logActivity(user.id, movieId, currentMovie.title, 'added_to_watchlist', details);
        logged = true;
      }

      if (!logged && updates.status && updates.status !== currentMovie.status) {
        await logActivity(user.id, movieId, currentMovie.title, 'status_changed', {
          ...details,
          oldStatus: currentMovie.status,
          newStatus: updates.status,
        });
        logged = true;
      }

      if (
        !logged &&
        updates.ratings?.overall &&
        updates.ratings.overall > 0 &&
        updates.ratings.overall !== currentMovie.ratings?.overall
      ) {
        await logActivity(user.id, movieId, currentMovie.title, 'rating_changed', {
          ...details,
          rating: updates.ratings.overall,
        });
        logged = true;
      }

      if (!logged && Object.keys(updates).length > 0) {
        await logActivity(user.id, movieId, currentMovie.title, 'updated', details);
      }
    }

    void refreshMovie(queryClient, user.id, movieId);
  };

  const removeMovie = async (movieId: string) => {
    if (!user) return;

    const movie = query.data?.find((m) => m.id === movieId);
    const { error } = await supabase.from('movies').delete().eq('id', movieId);
    if (error) throw error;

    dropMovie(queryClient, user.id, movieId);
    if (movie) {
      // movie row is gone, so movie_id must be null or the activity FK rejects the insert
      await logActivity(user.id, null, movie.title, 'removed', { mediaType: movie.type });
    }
  };

  return {
    movies: movies ?? [],
    loading: query.isLoading,
    error: query.error,
    addMovie,
    updateMovie,
    removeMovie,
    /** The title as the server has it now (null: gone), put into the cache. Rejects offline. */
    reloadMovie: (movieId: string, current?: () => boolean) =>
      user ? reloadMovie(queryClient, user.id, movieId, current) : Promise.reject(new Error('not_authenticated')),
  };
}
