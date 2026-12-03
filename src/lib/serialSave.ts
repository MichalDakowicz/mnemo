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

/** A save's id and clock, with the edit they were made for. */
export type SaveAttempt<F> = { key: string; form: F; base: F; id: string; now: string };

/**
 * The attempt for writing `form` over `base` on title `key`: the previous one while it is the
 * same edit (a retry), else a new id and clock. Same id and same clock make the same request.
 */
export function saveAttempt<F>(prev: SaveAttempt<F> | null, key: string, form: F, base: F, now = () => new Date().toISOString()): SaveAttempt<F> {
  if (prev && prev.key === key && prev.form === form && prev.base === base) return prev;
  return { key, form, base, id: saveId(), now: now() };
}
