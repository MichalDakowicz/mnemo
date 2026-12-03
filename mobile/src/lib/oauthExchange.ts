export type OAuthExchangeResult = { ok: true } | { ok: false; error: Error; timedOut?: true };

type ExchangeFn = (code: string) => Promise<{ error: { message: string } | null }>;

export type OAuthExchanger = {
  /** Exchanges a PKCE code once per code across concurrent and sequential warm/cold callers. */
  exchange: (code: string) => Promise<OAuthExchangeResult>;
  /** True while an exchange for this code is still running. */
  isInFlight: (code: string) => boolean;
  /** Waits for any currently running exchange to settle. */
  waitForInFlight: () => Promise<void>;
  /** True once, within a minute of a successful exchange (so a saved link code is restored only after success). */
  consumeSuccess: () => boolean;
  /** Clears the pending success flag (e.g. starting a fresh sign-in or signing out). */
  clearSuccess: () => void;
};

function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === 'object' && err && 'message' in err) return new Error(String((err as { message: unknown }).message));
  return new Error('Sign-in failed');
}

/**
 * Deduplicates PKCE code exchanges across warm (WebBrowser) and cold (Linking) callback paths.
 * Each code runs `exchange` at most once; failures invoke `onFailure` once and never mark success.
 */
export function createOAuthExchanger(deps: {
  exchange: ExchangeFn;
  onFailure?: (error: Error) => void | Promise<void>;
  /** Stops waiting after this long without cancelling the exchange (default 15 s). */
  timeoutMs?: number;
  now?: () => number;
}): OAuthExchanger {
  const cache = new Map<string, Promise<OAuthExchangeResult>>();
  const inFlight = new Set<string>();
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const now = deps.now ?? Date.now;
  let active: Promise<unknown> | null = null;
  let succeededAt: number | null = null;
  let generation = 0;

  const notifyFailure = async (error: Error) => {
    try {
      await deps.onFailure?.(error);
    } catch {
      // cleanup errors never mask the exchange error
    }
  };

  const settle = async (code: string, startedIn: number): Promise<OAuthExchangeResult> => {
    try {
      const { error } = await deps.exchange(code);
      if (error) throw toError(error);
      if (generation === startedIn) succeededAt = now();
      return { ok: true };
    } catch (err) {
      const error = toError(err);
      if (generation === startedIn) {
        succeededAt = null;
        await notifyFailure(error);
      }
      return { ok: false, error };
    } finally {
      inFlight.delete(code);
    }
  };

  return {
    exchange: (code: string) => {
      const existing = cache.get(code);
      if (existing) return existing;
      inFlight.add(code);
      const tracked = settle(code, generation).finally(() => {
        if (active === tracked) active = null;
      });
      active = tracked;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<OAuthExchangeResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true, error: new Error('Sign-in took too long. Try again.') }), timeoutMs);
      });
      const promise = Promise.race([tracked, timeout]).finally(() => clearTimeout(timer));
      cache.set(code, promise);
      return promise;
    },
    isInFlight: (code: string) => inFlight.has(code),
    waitForInFlight: async () => {
      await active;
    },
    consumeSuccess: () => {
      const fresh = succeededAt !== null && now() - succeededAt < 60_000;
      succeededAt = null;
      return fresh;
    },
    clearSuccess: () => {
      generation++;
      succeededAt = null;
    },
  };
}
