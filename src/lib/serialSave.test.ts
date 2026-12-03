import { describe, expect, it } from 'vitest';

import { answeredError, saveId, serialSaver, writeAttempts, type SaveAttempt, type SaveOutcome } from './serialSave';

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
  const T = () => 'T';

  it('replays an unanswered save unchanged before the edits made after it, then sends those under a new id', async () => {
    const F1 = { v: 1 };
    const base0 = { v: 0 };
    const store = { current: { key: 'm1', form: F1, base: base0, id: 'old', now: 'T0' } as SaveAttempt<Edit> | null };
    let base = base0;
    const form = { v: 0 }; // the user reverted after the lost save
    const sent: { id: string; form: Edit; base: Edit; now: string }[] = [];
    await writeAttempts(store, 'm1', () => ({ form, base }), async (a) => {
      sent.push({ id: a.id, form: a.form, base: a.base, now: a.now });
      base = a.form; // the save landed: the base moves to what it wrote
    }, T);
    expect(sent).toEqual([
      { id: 'old', form: F1, base: base0, now: 'T0' },
      { id: expect.not.stringMatching(/^old$/), form, base: F1, now: 'T' },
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
    const other = { key: 'm2', form: { v: 9 }, base: { v: 0 }, id: 'x', now: 'T0' };
    const store = { current: other as SaveAttempt<Edit> | null };
    const sent: string[] = [];
    await writeAttempts(store, 'm1', () => ({ form: { v: 1 }, base: { v: 0 } }), async (a) => void sent.push(a.key), T);
    expect(sent).toEqual(['m1']);
    await writeAttempts({ current: null }, 'm1', () => null, async () => void sent.push('never'), T);
    expect(sent).toEqual(['m1']);
  });
});

describe('answeredError', () => {
  it('is true only for a SQLSTATE the database answered with', () => {
    expect(answeredError({ code: 'P0001', message: 'invalid_input' })).toBe(true);
    expect(answeredError({ code: '42501' })).toBe(true);
    expect(answeredError({ code: '', message: 'TypeError: Failed to fetch' })).toBe(false);
    expect(answeredError({ code: 'PGRST301' })).toBe(false);
    expect(answeredError(new Error('not_authenticated'))).toBe(false);
    expect(answeredError(null)).toBe(false);
  });
});
