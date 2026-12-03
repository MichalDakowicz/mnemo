import { useCallback, useEffect, useRef, useState } from 'react';

import { useMovies } from '@/hooks/useMovies';
import { fromMovie, type EditForm } from '@/lib/editForm';
import { failedSave, serialSaver, writeAttempts, type SaveAttempt, type SaveOutcome } from '@/lib/serialSave';
import { foldSaved, planSave } from '@/lib/titleSave';
import { keepDraft, unsavedEdits as unsaved, unsavedEpoch, type UnsavedEdit } from '@/lib/unsavedEdits';
import type { Movie } from '@/types/movie';

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

const SAVE_DELAY_MS = 700;
const DISCARDING = new Error('discarding'); // a send refused while Discard reloads
const EXPIRED_DROPPED =
  'Changes from more than 25 days ago could not be confirmed and were not kept. This is the title as saved.';
const RELOAD_FAILED = 'Could not load the saved title. Try again when online.';

/**
 * The title page's form and its autosave: every commit updates the form at once and is
 * written, debounced, as what changed since the last save (movie_save, one save at a time).
 *
 * - A save with no answer may have landed: it is replayed unchanged (same id) before anything
 *   newer (writeAttempts). Failed edits are kept for a reopen (unsavedEdits).
 * - An expired save (older than ATTEMPT_MAX_AGE_MS, 25 days) is never sent: the title is
 *   reloaded and the expired save and every edit made after it are dropped, with a notice.
 *   Offline, everything stays pending and Retry reloads again.
 * - A reload (Discard, expiry) is superseded by any commit, Retry, Discard, send or title
 *   switch that happens while it runs, and then changes nothing. While Discard reloads,
 *   nothing is written.
 */
export function useTitleSave(movie: Movie | null) {
  const { updateMovie, reloadMovie } = useMovies();
  const [form, setForm] = useState<EditForm | null>(null);
  // The form as loaded or last saved: a save sends only what differs from it (changedPayload).
  const [base, setBase] = useState<EditForm | null>(null);
  const [initFor, setInitFor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  // The error's text in 'error'; a notice (nothing to retry) otherwise.
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  // The failed save may have landed: Discard must say so and reload the server's copy.
  const [mayHaveSaved, setMayHaveSaved] = useState(false);

  // Initialise once per title: later cache refreshes (realtime, our own writes) must not
  // clobber what is being typed.
  if (movie && initFor !== movie.id) {
    const loaded = fromMovie(movie);
    const draft = unsaved.get(movie.id);
    setInitFor(movie.id);
    setForm(draft?.form ?? loaded);
    setBase(draft?.base ?? loaded);
    setSaveState('idle');
    setSaveMessage(null);
    setMayHaveSaved(false);
  } else if (!movie && initFor) {
    setInitFor(null);
    setForm(null);
    setBase(null);
  }

  const show = (state: SaveState, message: string | null = null, landed = false) => {
    setSaveState(state);
    setSaveMessage(message);
    setMayHaveSaved(landed);
  };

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
  const opRef = useRef(0); // bumped by anything a running reload must not override
  // Discard is reloading (its op number): nothing may be written meanwhile.
  const discardingRef = useRef<number | null>(null);
  /** Something newer than a running reload: it no longer applies, and writing may resume. */
  const supersede = () => {
    opRef.current += 1;
    discardingRef.current = null;
  };
  const syncRefs = () => {
    if (refsFor.current === initFor) return;
    refsFor.current = initFor;
    saver.settle(); // the previous row's queue is not this row's (no no-op "Saved" flash)
    formRef.current = form;
    baseRef.current = base;
    const draft = initFor ? unsaved.get(initFor) : undefined;
    lastAttempt.current = draft?.attempt ?? null;
    supersede();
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

  const showForm = (next: EditForm, nextBase: EditForm) => {
    formRef.current = next;
    baseRef.current = nextBase;
    setForm(next);
    setBase(nextBase);
  };

  /** The title as the server has it, or 'failed' (offline) / 'superseded' (something newer ran). */
  const reloadTitle = async (m: Movie): Promise<{ live: Movie | null } | 'failed' | 'superseded'> => {
    const op = opRef.current;
    const current = () => op === opRef.current && movieRef.current?.id === m.id;
    try {
      const live = await reloadRef.current(m.id, current);
      return current() ? { live } : 'superseded';
    } catch {
      return current() ? 'failed' : 'superseded';
    }
  };

  /** Shows `live` with nothing pending: no draft, no owed save. */
  const dropPending = (m: Movie, live: Movie | null) => {
    unsaved.delete(m.id);
    lastAttempt.current = null;
    saver.settle();
    if (live) showForm(fromMovie(live), fromMovie(live));
  };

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
    // While Discard reloads, the edits are being dropped: nothing is sent, nothing is kept.
    const discarding = () => discardingRef.current !== null;
    if (discarding()) return 'error';
    let lastBase = baseRef.current ?? form0;
    let sending: SaveAttempt<EditForm> | null = null;

    const send = async (attempt: SaveAttempt<EditForm>) => {
      if (discarding()) throw DISCARDING; // left pending: a failed Discard leaves it to replay
      const plan = planSave(attempt.base, attempt.form, m, attempt.now);
      if (!plan.send) {
        unsaved.delete(m.id); // nothing left to write: a reopen must not bring an old edit back
        if (stillHere()) show(plan.remove ? 'idle' : 'saved');
        return;
      }
      if (stillHere()) show('saving');
      opRef.current += 1; // a reload started before this write must not override what it writes
      sending = attempt;
      const { updates, patch, fields, meaningful } = plan;
      await updateRef.current(m.id, updates, { silent: !meaningful, save: { id: attempt.id, ops: patch, fields } });
      sending = null;
      unsaved.delete(m.id);
      const f = attempt.form;
      const { saved, fold } = foldSaved(f, updates);
      lastBase = saved;
      if (!stillHere()) {
        // a replay that landed after the page moved on: what was edited after it is still owed
        if (f !== form0) keep({ form: fold(form0), base: saved, attempt: null });
        return;
      }
      showForm(formRef.current ? fold(formRef.current) : saved, saved);
      show('saved');
    };

    try {
      const expired = await writeAttempts(
        lastAttempt,
        m.id,
        () =>
          stillHere() && !discarding() && formRef.current
            ? { form: formRef.current, base: baseRef.current ?? formRef.current }
            : null,
        send,
      );
      if (discarding()) return 'error';
      if (expired && stillHere()) return await expire(m, expired, keep);
    } catch (error) {
      if (error === DISCARDING) return 'error';
      const failure = failedSave<EditForm>(error, sending);
      if (!failure.replay && lastAttempt.current === sending) lastAttempt.current = null;
      if (failure.keep) {
        keep(stillHere()
          ? { form: formRef.current ?? form0, base: baseRef.current ?? lastBase, attempt: failure.replay }
          : { form: form0, base: lastBase, attempt: failure.replay });
      }
      if (!stillHere()) return 'done'; // the queue moves on to the row the page shows now
      show('error', failure.message, !!failure.replay);
      return 'error';
    }
    return 'done';
  };

  /** An expired save: never sent. Reload, then drop it and every edit after it, with a notice. */
  const expire = async (m: Movie, expired: SaveAttempt<EditForm>, keep: (edit: UnsavedEdit) => void): Promise<SaveOutcome> => {
    const f = formRef.current;
    const reloaded = await reloadTitle(m);
    if (reloaded === 'superseded') return 'done'; // still pending: whatever superseded it writes again
    if (reloaded === 'failed') {
      keep({ form: f ?? expired.form, base: baseRef.current ?? expired.base, attempt: expired });
      show('error', RELOAD_FAILED, true);
      return 'error'; // the expired save stays pending, so Retry reloads again
    }
    dropPending(m, reloaded.live);
    show('idle', reloaded.live ? EXPIRED_DROPPED : null);
    return 'done';
  };

  useEffect(() => {
    syncRefs();
    movieRef.current = movie;
    updateRef.current = updateMovie;
    reloadRef.current = reloadMovie;
    setWrite(write);
  });

  const flush = useCallback(() => saver.flush(), [saver]);

  // Reopened with edits whose save had failed: queue them again (an expired save reloads the
  // title first: write).
  useEffect(() => {
    if (initFor && unsaved.has(initFor)) {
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
    supersede();
    formRef.current = next; // before touch: a write already in flight loops and must see this edit
    setForm(next);
    saver.touch();
    setRevision((r) => r + 1);
  };

  /** Sends what failed; an expired save reloads the title first. */
  const retrySave = () => {
    supersede();
    saver.touch(); // after a failed reload nothing new is marked pending
    void flush();
  };

  /** Drops what could not be saved (and any save still owed) and shows the title as the server has it. */
  const discardChanges = async () => {
    const m = movieRef.current;
    if (!m) return;
    supersede();
    const op = opRef.current;
    discardingRef.current = op;
    const reloaded = await reloadTitle(m);
    if (discardingRef.current === op) discardingRef.current = null; // settled, superseded or not
    if (reloaded === 'superseded') return;
    if (reloaded === 'failed') return show('error', RELOAD_FAILED, mayHaveSaved);
    dropPending(m, reloaded.live);
    show('idle');
  };

  return {
    form,
    commit,
    saveState,
    saveMessage,
    mayHaveSaved,
    retrySave,
    discardChanges,
    /** Nothing still waiting is written (the title is being removed). */
    settle: () => saver.settle(),
  };
}
