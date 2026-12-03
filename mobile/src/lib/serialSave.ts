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
 */
export async function writeAttempts<F>(
  store: { current: SaveAttempt<F> | null },
  key: string,
  edit: () => { form: F; base: F } | null,
  send: (attempt: SaveAttempt<F>) => Promise<void>,
  now = () => new Date().toISOString(),
): Promise<void> {
  for (;;) {
    const replay = store.current?.key === key ? store.current : null;
    const next = replay ? null : edit();
    if (!replay && !next) return;
    const attempt = replay ?? { key, ...next!, id: saveId(), now: now() };
    store.current = attempt;
    await send(attempt);
    if (store.current === attempt) store.current = null;
    if (!replay) return;
  }
}

/**
 * True for an error the database itself answered (a Postgres SQLSTATE such as P0001 or 42501):
 * the RPC's transaction rolled back, so that save did not land and needs no replay. Anything
 * else (no response, a gateway page, a timeout) may have landed.
 */
export function answeredError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code);
}
