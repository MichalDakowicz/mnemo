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
    while (saved !== revision) {
      const target = revision;
      if ((await write()) === 'error') return;
      saved = Math.max(saved, target);
    }
  };

  return {
    touch() {
      revision += 1;
    },
    // A flush asked for during a write waits for that loop, which also writes anything newer.
    flush() {
      // cleared in a later microtask, so an empty loop cannot clear it before it is set
      running ??= loop().finally(() => {
        running = null;
      });
      return running;
    },
    settle() {
      saved = revision;
    },
    pending: () => saved !== revision,
  };
}

/** An id for one save attempt (movie_save is idempotent per id). Unique, not secret. */
export function saveId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
