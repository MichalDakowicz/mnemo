// One autosave queue per title. Saves never overlap: a flush while one is running only
// marks more work, and the running loop writes again until the latest revision is on
// disk. Nothing counts as saved until its write has come back, so a failed write leaves
// the revision pending for the next flush (or a retry).

export type SaveOutcome = 'done' | 'error';

export type SerialSaver = {
  /** Something changed: a newer revision now waits to be written. */
  touch(): void;
  /** Write until nothing newer waits. `write` reads the latest state itself. */
  flush(): Promise<void>;
  /** Treat everything so far as handled (the title was removed, or must not be saved). */
  settle(): void;
  pending(): boolean;
};

export function serialSaver(write: () => Promise<SaveOutcome>): SerialSaver {
  let revision = 0;
  let saved = 0;
  let running = false;

  return {
    touch() {
      revision += 1;
    },
    async flush() {
      if (running) return;
      running = true;
      try {
        while (saved !== revision) {
          const target = revision;
          if ((await write()) === 'error') return;
          saved = Math.max(saved, target);
        }
      } finally {
        running = false;
      }
    },
    settle() {
      saved = revision;
    },
    pending: () => saved !== revision,
  };
}
