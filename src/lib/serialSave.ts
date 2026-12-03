// One autosave queue per title. Saves never overlap: a flush while one is running only
// marks more work, and the running loop writes again until the latest revision is on
// disk. Nothing counts as saved until its write has come back, so a failed write leaves
// the revision pending for the next flush (or a retry).

export type SaveOutcome = 'done' | 'error';

export type SerialSaver = {
  /** Something changed: a newer revision now waits to be written. */
  touch(): void;
  /** Write until nothing newer waits (or a write fails). `write` reads the latest state itself. */
  flush(): Promise<void>;
  /** Treat everything so far as handled (the title was removed, or must not be saved). */
  settle(): void;
  pending(): boolean;
};

export function serialSaver(write: () => Promise<SaveOutcome>): SerialSaver {
  let revision = 0;
  let saved = 0;
  let running: Promise<void> | null = null;

  const loop = async () => {
    try {
      while (saved !== revision) {
        const target = revision;
        if ((await write()) === 'error') return;
        saved = Math.max(saved, target);
      }
    } finally {
      running = null; // in the same tick as the last check, so a touch right after starts a new loop
    }
  };

  return {
    touch() {
      revision += 1;
    },
    // A flush asked for during a write waits for that loop, which also writes anything newer.
    flush() {
      if (running) return running;
      // nothing waits: no loop, so the loop's first step is always an await and `running` is set first
      if (saved === revision) return Promise.resolve();
      running = loop();
      return running;
    },
    settle() {
      saved = revision;
    },
    pending: () => saved !== revision,
  };
}

/**
 * An id for one save attempt (movie_save is idempotent per id). The server scopes ids to the
 * title, whose owner it checks, so it only has to be unique among one title's saves, not secret.
 */
export function saveId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** A save's id and clock, with the edit (form over base, on title `key`) they were made for. */
export type SaveAttempt<F> = { key: string; form: F; base: F; id: string; now: string };

/**
 * One autosave step for title `key`. A save that went out and was never answered (`store`
 * holds it) may have landed, so it is sent again first exactly as it was - same edit, same id,
 * same clock - and the server ignores it if it did. Only once it is confirmed does `edit()`
 * (read after, so it sees the base that save moved) go out, under a new id. `store` holds an
 * attempt from just before it is sent until it is confirmed, so a failure leaves it there to
 * replay; `send` throws on failure. `edit()` returning null (the page left the title) stops.
 * Returns a pending attempt too old to replay, unsent and still pending (the caller reloads
 * the title before dropping it), else null.
 */
export async function writeAttempts<F>(
  store: { current: SaveAttempt<F> | null },
  key: string,
  edit: () => { form: F; base: F } | null,
  send: (attempt: SaveAttempt<F>) => Promise<void>,
  now = () => new Date().toISOString(),
): Promise<SaveAttempt<F> | null> {
  for (;;) {
    const replay = store.current?.key === key ? store.current : null;
    // too old to replay: the server forgets save ids after 30 days, so it could apply twice
    if (replay && isStaleAttempt(replay, Date.parse(now()))) return replay;
    const next = replay ? null : edit();
    if (!replay && !next) return null;
    const attempt = replay ?? { key, ...next!, id: saveId(), now: now() };
    store.current = attempt;
    await send(attempt);
    if (store.current === attempt) store.current = null;
    if (!replay) return null;
  }
}

/**
 * A pending save older than this is never replayed. Must stay below how long movie_save keeps
 * save ids (30 days: supabase/migrations/20261203120000_movie_saves_retention.sql), or a late
 * replay would find its id swept and apply twice.
 */
export const ATTEMPT_MAX_AGE_MS = 25 * 24 * 60 * 60 * 1000;

export function isStaleAttempt(attempt: { now: string }, nowMs = Date.now()): boolean {
  return !(nowMs - Date.parse(attempt.now) < ATTEMPT_MAX_AGE_MS);
}

type SaveError = { code?: unknown; status?: unknown; message?: unknown };

/** A failed request as an Error carrying its PostgREST code and HTTP status, whatever came back. */
export function saveError(error: unknown, status: number): Error & { code?: unknown; status: number } {
  const e = typeof error === 'object' && error !== null ? (error as SaveError) : { message: String(error) };
  const message = typeof e.message === 'string' ? e.message : String(error);
  return Object.assign(new Error(message), { code: e.code, status });
}

const answered2xx = (status: number) => status >= 200 && status < 300;
const SQLSTATE = /^[0-9A-Z]{5}$/;

/**
 * Whether a failed save may still have landed, so it must be replayed (same id) before
 * anything newer. Only when nothing came back that proves otherwise: no response (status 0),
 * a timeout (408), a 5xx that is not the database's own answer, or a 2xx whose body did not
 * read (cut off after the commit, a captive portal). A SQLSTATE (the RPC's
 * transaction rolled back), a PostgREST PGRST error, any other 4xx (a proxy refusing the
 * request: it never reached the database) and a local not_authenticated did not commit.
 */
export function saveMayHaveLanded(error: unknown): boolean {
  const e = (error ?? {}) as SaveError;
  if (e.message === 'not_authenticated') return false;
  const status = typeof e.status === 'number' ? e.status : 0;
  if (answered2xx(status)) return true;
  if (typeof e.code === 'string' && (SQLSTATE.test(e.code) || e.code.startsWith('PGRST'))) return false;
  return status === 0 || status === 408 || status >= 500;
}

/** A few words on why a save failed, for the page's error line. */
export function saveFailureReason(error: unknown): string {
  const e = (error ?? {}) as SaveError;
  if (e.message === 'not_authenticated') return 'You are signed out';
  if (e.message === 'not_found') return 'This title is no longer in your library';
  if (e.message === 'invalid_input') return 'The server refused this change';
  const status = typeof e.status === 'number' ? e.status : 0;
  if (status === 0) return 'No connection';
  if (status === 408 || status >= 500 || answered2xx(status)) return 'The server did not answer';
  return 'The server refused this change';
}

/** What a failed save leaves behind: the attempt to replay (only one that may have landed), whether
 * to keep the draft for a reopen (not when signed out: drafts went with the session), the message. */
export function failedSave<F>(error: unknown, sending: SaveAttempt<F> | null) {
  const replay = sending && saveMayHaveLanded(error) ? sending : null;
  const signedOut = (error as { message?: unknown } | null)?.message === 'not_authenticated';
  return { replay, keep: !signedOut, message: `Could not save: ${saveFailureReason(error)}.` };
}
