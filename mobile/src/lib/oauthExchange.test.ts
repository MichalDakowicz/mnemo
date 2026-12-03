import { describe, expect, it, vi } from 'vitest';

import { createOAuthExchanger } from './oauthExchange';

describe('createOAuthExchanger', () => {
  it('deduplicates concurrent and sequential calls for the same code', async () => {
    let finish!: (v: { error: null }) => void;
    const exchange = vi.fn(() => new Promise<{ error: null }>((r) => { finish = r; }));
    const onFailure = vi.fn();
    const ex = createOAuthExchanger({ exchange, onFailure });

    const a = ex.exchange('code-1');
    const b = ex.exchange('code-1');
    expect(ex.isInFlight('code-1')).toBe(true);
    expect(exchange).toHaveBeenCalledTimes(1);

    finish({ error: null });
    expect(await Promise.all([a, b])).toEqual([{ ok: true }, { ok: true }]);
    expect(ex.isInFlight('code-1')).toBe(false);

    // A later callback delivery with the same code returns the cached result without re-exchanging.
    expect(await ex.exchange('code-1')).toEqual({ ok: true });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('marks success once and clears saved link codes on failure', async () => {
    const onFailure = vi.fn();
    const exchange = vi.fn(async (code: string) => (code === 'good' ? { error: null } : { error: { message: 'invalid_grant' } }));
    const ex = createOAuthExchanger({ exchange, onFailure });

    expect(ex.consumeSuccess()).toBe(false);

    const bad = await ex.exchange('bad');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.message).toBe('invalid_grant');
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(ex.consumeSuccess()).toBe(false);

    // Repeat call for the failed code does not re-run exchange or onFailure.
    expect((await ex.exchange('bad')).ok).toBe(false);
    expect(onFailure).toHaveBeenCalledTimes(1);

    expect(await ex.exchange('good')).toEqual({ ok: true });
    expect(ex.consumeSuccess()).toBe(true);
    expect(ex.consumeSuccess()).toBe(false);
  });

  it('handles thrown errors and waits for in-flight exchanges', async () => {
    let fail!: (e: Error) => void;
    const exchange = vi.fn(() => new Promise<{ error: null }>((_r, rej) => { fail = rej; }));
    const onFailure = vi.fn();
    const ex = createOAuthExchanger({ exchange, onFailure });

    const pending = ex.exchange('boom');
    let waited = false;
    const wait = ex.waitForInFlight().then(() => { waited = true; });
    expect(waited).toBe(false);

    fail(new Error('network down'));
    const res = await pending;
    await wait;
    expect(waited).toBe(true);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toBe('network down');
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(ex.consumeSuccess()).toBe(false);
  });
});

describe('createOAuthExchanger limits', () => {
  it('stops waiting at the timeout and tracks a late success', async () => {
    vi.useFakeTimers();
    try {
      const { promise, resolve } = Promise.withResolvers<{ error: null }>();
      const onFailure = vi.fn();
      const ex = createOAuthExchanger({ exchange: () => promise, onFailure, timeoutMs: 15_000 });
      const result = ex.exchange('hung');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await result).toMatchObject({ ok: false, timedOut: true });
      expect(onFailure).not.toHaveBeenCalled();
      expect(ex.isInFlight('hung')).toBe(true);
      expect(ex.consumeSuccess()).toBe(false);

      resolve({ error: null });
      await ex.waitForInFlight();
      expect(ex.isInFlight('hung')).toBe(false);
      expect(ex.consumeSuccess()).toBe(true);
      expect(onFailure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not restore success from an exchange invalidated while pending', async () => {
    const { promise, resolve } = Promise.withResolvers<{ error: null }>();
    const ex = createOAuthExchanger({ exchange: () => promise });
    const result = ex.exchange('old');
    ex.clearSuccess();
    resolve({ error: null });
    expect(await result).toEqual({ ok: true });
    expect(ex.consumeSuccess()).toBe(false);
  });

  it('forgets a success after a minute', async () => {
    let t = 1_000;
    const ex = createOAuthExchanger({ exchange: async () => ({ error: null }), now: () => t });
    await ex.exchange('a');
    t += 61_000;
    expect(ex.consumeSuccess()).toBe(false);
    await ex.exchange('b');
    t += 30_000;
    expect(ex.consumeSuccess()).toBe(true);
  });
});
