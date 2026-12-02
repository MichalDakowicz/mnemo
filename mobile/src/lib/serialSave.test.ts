import { describe, expect, it } from 'vitest';

import { serialSaver, type SaveOutcome } from './serialSave';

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
  });
});
