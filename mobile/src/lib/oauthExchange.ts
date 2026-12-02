export type OAuthExchangeResult = { ok: true } | { ok: false; error: Error };

type ExchangeFn = (code: string) => Promise<{ error: { message: string } | null }>;

export type OAuthExchanger = {
  /** Exchanges a PKCE code once per code across concurrent and sequential warm/cold callers. */
  exchange: (code: string) => Promise<OAuthExchangeResult>;
  /** True while an exchange for this code is still running. */
  isInFlight: (code: string) => boolean;
  /** Waits for any currently running exchange to settle. */
  waitForInFlight: () => Promise<void>;
  /** True once after a successful exchange (so a saved link code is restored only after success). */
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
  onFailure?: () => void | Promise<void>;
}): OAuthExchanger {
  const cache = new Map<string, Promise<OAuthExchangeResult>>();
  const inFlight = new Set<string>();
  let active: Promise<unknown> | null = null;
  let succeeded = false;

  const notifyFailure = async () => {
    try {
      await deps.onFailure?.();
    } catch {
      // cleanup errors never mask the exchange error
    }
  };

  const run = async (code: string): Promise<OAuthExchangeResult> => {
    try {
      const { error } = await deps.exchange(code);
      if (error) {
        succeeded = false;
        await notifyFailure();
        return { ok: false, error: toError(error) };
      }
      succeeded = true;
      return { ok: true };
    } catch (err) {
      succeeded = false;
      await notifyFailure();
      return { ok: false, error: toError(err) };
    } finally {
      inFlight.delete(code);
    }
  };

  return {
    exchange: (code: string) => {
      const existing = cache.get(code);
      if (existing) return existing;
      inFlight.add(code);
      const promise = run(code);
      cache.set(code, promise);
      const tracked: Promise<unknown> = promise.finally(() => {
        if (active === tracked) active = null;
      });
      active = tracked;
      return promise;
    },
    isInFlight: (code: string) => inFlight.has(code),
    waitForInFlight: async () => {
      await active;
    },
    consumeSuccess: () => {
      if (!succeeded) return false;
      succeeded = false;
      return true;
    },
    clearSuccess: () => {
      succeeded = false;
    },
  };
}
