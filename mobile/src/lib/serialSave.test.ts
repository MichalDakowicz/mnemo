import { describe, expect, it } from 'vitest';

import {
  isStaleAttempt,
  saveFailureReason,
  saveId,
  failedSave,
  saveError,
  saveMayHaveLanded,
  serialSaver,
  writeAttempts,
  type SaveAttempt,
  type SaveOutcome,
} from './serialSave';

function deferred() {
  let resolve!: (v: SaveOutcome) => void;
  const promise = new Promise<SaveOutcome>((r) => (resolve = r));
  return { promise, resolve };
}

describe('serialSaver', () => {
  it('never runs two writes at once and writes again for a change made mid-write', async () => {
    let value = 'A';
    const written: string[] = [];
    const gates: ReturnType<typeof deferred>[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const saver = serialSaver(async () => {
      const snapshot = value;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = deferred();
      gates.push(gate);
      const outcome = await gate.promise;
      inFlight -= 1;
      if (outcome === 'done') written.push(snapshot);
      return outcome;
    });

    value = 'B';
    saver.touch();
    const first = saver.flush();
    // back to A while B is still on its way: the A must be written after B lands
    value = 'A';
    saver.touch();
    void saver.flush(); // a no-op while the first loop runs
    gates[0].resolve('done');
    await Promise.resolve();
    await Promise.resolve();
    expect(gates).toHaveLength(2);
    gates[1].resolve('done');
    await first;

    expect(written).toEqual(['B', 'A']);
    expect(maxInFlight).toBe(1);
    expect(saver.pending()).toBe(false);
  });

  it('keeps a revision pending when its write fails, until a later flush succeeds', async () => {
    let outcome: SaveOutcome = 'error';
    let calls = 0;
    const saver = serialSaver(async () => {
      calls += 1;
      return outcome;
    });
    saver.touch();
    await saver.flush();
    expect(saver.pending()).toBe(true);
    outcome = 'done';
    await saver.flush();
    expect(saver.pending()).toBe(false);
    expect(calls).toBe(2);
  });

  it('does nothing when nothing changed, and settle drops pending work', async () => {
    let calls = 0;
    const saver = serialSaver(async () => {
      calls += 1;
      return 'done';
    });
    await saver.flush();
    saver.touch();
    saver.settle();
    await saver.flush();
    expect(calls).toBe(0);
    // and an empty flush does not leave the queue stuck
    saver.touch();
    await saver.flush();
    expect(calls).toBe(1);
  });
});

describe('serialSaver, flush during a write', () => {
  it('returns the running loop, so awaiting it waits for the write in flight', async () => {
    let release!: () => void;
    const saver = serialSaver(() => new Promise<SaveOutcome>((r) => (release = () => r('done'))));
    saver.touch();
    const first = saver.flush();
    const second = saver.flush();
    expect(second).toBe(first);
    let done = false;
    void second.then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    await second;
    expect(done).toBe(true);
  });
});

describe('saveId', () => {
  it('looks like a uuid', () => {
    expect(saveId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe('serialSaver, touch right after a flush', () => {
  it('writes a change made right after an empty flush instead of handing back a finished loop', async () => {
    let calls = 0;
    const saver = serialSaver(async () => {
      calls += 1;
      return 'done';
    });
    const empty = saver.flush();
    saver.touch();
    await saver.flush();
    await empty;
    expect(calls).toBe(1);
    expect(saver.pending()).toBe(false);
  });

  it('starts a new loop for a change made right after the last write landed', async () => {
    let calls = 0;
    const saver = serialSaver(async () => {
      calls += 1;
      return 'done';
    });
    saver.touch();
    const first = saver.flush();
    await first;
    saver.touch();
    const second = saver.flush();
    expect(second).not.toBe(first);
    await second;
    expect(calls).toBe(2);
  });
});

describe('writeAttempts', () => {
  type Edit = { v: number };
  const T = () => '2026-12-03T12:00:00.000Z';
  const T0 = '2026-12-03T11:00:00.000Z';

  it('replays an unanswered save unchanged before the edits made after it, then sends those under a new id', async () => {
    const F1 = { v: 1 };
    const base0 = { v: 0 };
    const store = { current: { key: 'm1', form: F1, base: base0, id: 'old', now: T0 } as SaveAttempt<Edit> | null };
    let base = base0;
    const form = { v: 0 }; // the user reverted after the lost save
    const sent: { id: string; form: Edit; base: Edit; now: string }[] = [];
    await writeAttempts(store, 'm1', () => ({ form, base }), async (a) => {
      sent.push({ id: a.id, form: a.form, base: a.base, now: a.now });
      base = a.form; // the save landed: the base moves to what it wrote
    }, T);
    expect(sent).toEqual([
      { id: 'old', form: F1, base: base0, now: T0 },
      { id: expect.not.stringMatching(/^old$/), form, base: F1, now: T() },
    ]);
    expect(store.current).toBeNull();
  });

  it('keeps a failed attempt to replay, the same id next time, even after more edits', async () => {
    const store: { current: SaveAttempt<Edit> | null } = { current: null };
    let form = { v: 1 };
    const base = { v: 0 };
    const ids: string[] = [];
    await expect(
      writeAttempts(store, 'm1', () => ({ form, base }), async (a) => {
        ids.push(a.id);
        throw new Error('offline');
      }, T),
    ).rejects.toThrow('offline');
    expect(store.current?.form).toEqual({ v: 1 });
    form = { v: 2 };
    const forms: Edit[] = [];
    await writeAttempts(store, 'm1', () => ({ form, base }), async (a) => {
      ids.push(a.id);
      forms.push(a.form);
    }, T);
    expect(ids[1]).toBe(ids[0]);
    expect(forms).toEqual([{ v: 1 }, { v: 2 }]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("leaves another title's pending attempt alone and stops when the page left the title", async () => {
    const other = { key: 'm2', form: { v: 9 }, base: { v: 0 }, id: 'x', now: T0 };
    const store = { current: other as SaveAttempt<Edit> | null };
    const sent: string[] = [];
    await writeAttempts(store, 'm1', () => ({ form: { v: 1 }, base: { v: 0 } }), async (a) => void sent.push(a.key), T);
    expect(sent).toEqual(['m1']);
    await writeAttempts({ current: null }, 'm1', () => null, async () => void sent.push('never'), T);
    expect(sent).toEqual(['m1']);
  });

  it('hands back a pending save too old to replay, sends nothing and keeps it pending', async () => {
    const store = { current: { key: 'm1', form: { v: 1 }, base: { v: 0 }, id: 'old', now: '2026-11-01T12:00:00.000Z' } as SaveAttempt<Edit> | null };
    const sent: string[] = [];
    const old = store.current;
    expect(await writeAttempts(store, 'm1', () => ({ form: { v: 2 }, base: { v: 0 } }), async (a) => void sent.push(a.id), T)).toBe(old);
    expect(sent).toEqual([]);
    expect(store.current).toBe(old);
  });
});

describe('saveMayHaveLanded', () => {
  it('replays only what got no proof of failure: no response, 408, a non-database 5xx', () => {
    expect(saveMayHaveLanded({ code: '', message: 'TypeError: Failed to fetch', status: 0 })).toBe(true);
    expect(saveMayHaveLanded({ status: 408 })).toBe(true);
    expect(saveMayHaveLanded({ code: '', message: '<html>502</html>', status: 502 })).toBe(true);
    expect(saveMayHaveLanded(new TypeError('fetch failed'))).toBe(true);
    // a 2xx whose body would not parse: the server ran it
    expect(saveMayHaveLanded({ message: 'Unexpected end of JSON input', status: 200 })).toBe(true);
    expect(saveMayHaveLanded({ message: '<html>portal</html>', status: 200 })).toBe(true);
  });

  it('does not replay what never committed', () => {
    expect(saveMayHaveLanded({ code: 'P0001', message: 'invalid_input', status: 400 })).toBe(false);
    expect(saveMayHaveLanded({ code: '57014', status: 500 })).toBe(false);
    expect(saveMayHaveLanded({ code: 'PGRST301', status: 401 })).toBe(false);
    expect(saveMayHaveLanded({ code: 'PGRST000', status: 503 })).toBe(false);
    expect(saveMayHaveLanded({ code: '', message: '<html>413</html>', status: 413 })).toBe(false);
    expect(saveMayHaveLanded({ code: '', status: 403 })).toBe(false);
    expect(saveMayHaveLanded(new Error('not_authenticated'))).toBe(false);
  });
});

describe('saveFailureReason', () => {
  it('names the reason briefly', () => {
    expect(saveFailureReason({ message: 'invalid_input', code: 'P0001', status: 400 })).toBe('The server refused this change');
    expect(saveFailureReason({ message: 'not_found', code: 'P0001', status: 400 })).toBe('This title is no longer in your library');
    expect(saveFailureReason(new Error('not_authenticated'))).toBe('You are signed out');
    expect(saveFailureReason({ message: 'TypeError: Failed to fetch', status: 0 })).toBe('No connection');
    expect(saveFailureReason({ status: 502 })).toBe('The server did not answer');
    expect(saveFailureReason({ status: 413 })).toBe('The server refused this change');
    expect(saveFailureReason({ message: 'Unexpected end of JSON input', status: 200 })).toBe('The server did not answer');
  });
});

describe('saveError', () => {
  it('wraps any error body, a bare string too, as an Error with code and status', () => {
    const e = saveError({ message: 'invalid_input', code: 'P0001' }, 400);
    expect(e).toBeInstanceOf(Error);
    expect(e).toMatchObject({ message: 'invalid_input', code: 'P0001', status: 400 });
    expect(saveError('<html>413</html>', 413)).toMatchObject({ message: '<html>413</html>', status: 413 });
    expect(saveMayHaveLanded(saveError('<html>413</html>', 413))).toBe(false);
  });
});

describe('isStaleAttempt', () => {
  it('is stale past 25 days (ids are kept 30), or with no readable clock', () => {
    const now = Date.parse('2026-12-03T12:00:00.000Z');
    expect(isStaleAttempt({ now: '2026-11-08T12:01:00.000Z' }, now)).toBe(false);
    expect(isStaleAttempt({ now: '2026-11-08T11:59:00.000Z' }, now)).toBe(true);
    expect(isStaleAttempt({ now: 'junk' }, now)).toBe(true);
  });
});

describe('failedSave', () => {
  const sending = { key: 'm1', form: 1, base: 0, id: 'a', now: '2026-12-03T12:00:00.000Z' };
  it('replays only a save that may have landed, and keeps the draft', () => {
    expect(failedSave({ message: 'TypeError: Failed to fetch', status: 0 }, sending)).toEqual({
      replay: sending,
      keep: true,
      message: 'Could not save: No connection.',
    });
    expect(failedSave({ message: 'invalid_input', code: 'P0001', status: 400 }, sending)).toMatchObject({ replay: null, keep: true });
    expect(failedSave({ status: 0 }, null).replay).toBeNull();
  });

  it('keeps no draft when signed out', () => {
    expect(failedSave(new Error('not_authenticated'), sending)).toMatchObject({ replay: null, keep: false });
  });
});
