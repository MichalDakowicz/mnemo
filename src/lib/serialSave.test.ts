import { describe, expect, it } from 'vitest';

import { saveAttempt, saveId, serialSaver, type SaveOutcome } from './serialSave';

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

describe('saveAttempt', () => {
  const form = { a: 1 };
  const base = { a: 0 };
  it('reuses the id and the clock while the same edit is retried', () => {
    const first = saveAttempt(null, 'm1', form, base, () => 'T1');
    const retry = saveAttempt(first, 'm1', form, base, () => 'T2');
    expect(retry).toBe(first);
    expect(retry.now).toBe('T1');
  });

  it('takes a new id and clock once the form, the base or the title changes', () => {
    const first = saveAttempt(null, 'm1', form, base, () => 'T1');
    for (const next of [
      saveAttempt(first, 'm1', { a: 2 }, base, () => 'T2'),
      saveAttempt(first, 'm1', form, { a: 1 }, () => 'T2'),
      saveAttempt(first, 'm2', form, base, () => 'T2'),
    ]) {
      expect(next.id).not.toBe(first.id);
      expect(next.now).toBe('T2');
    }
  });
});
