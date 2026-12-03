import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  nonce: vi.fn(),
  signIn: vi.fn(),
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
  openBrowser: vi.fn(),
  exchange: vi.fn(),
  linkingUrl: vi.fn<() => string | null>(),
  clearInitialUrl: vi.fn(),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => mocks.storage.get(key) ?? null,
    setItem: async (key: string, value: string) => { mocks.storage.set(key, value); },
    removeItem: async (key: string) => { mocks.storage.delete(key); },
  },
}));
vi.mock('expo-linking', () => ({
  createURL: (path: string, options: { queryParams: { attempt: string } }) =>
    `mnemo://${path}?${new URLSearchParams(options.queryParams)}`,
  getLinkingURL: mocks.linkingUrl,
  clearInitialURL: mocks.clearInitialUrl,
}));
vi.mock('expo-modules-core', () => ({ uuid: { v4: mocks.nonce } }));
vi.mock('expo-web-browser', () => ({
  maybeCompleteAuthSession: vi.fn(),
  openAuthSessionAsync: mocks.openBrowser,
}));
vi.mock('@/lib/supabase', () => ({
  supabase: { auth: {
    signInWithOAuth: mocks.signIn,
    signInWithPassword: mocks.signInWithPassword,
    signOut: mocks.signOut,
    exchangeCodeForSession: mocks.exchange,
  } },
}));

const ATTEMPT = 'b45def94-88b6-463f-8229-a2e3eb3f5ba2';
const REDIRECT = `mnemo://auth-callback?attempt=${ATTEMPT}`;
const CALLBACK = `${REDIRECT}&code=provider-code`;
const ATTEMPT_KEY = 'mnemo:oauth-attempt';
const LINK_KEY = 'mnemo:link-code';

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.storage.clear();
  mocks.linkingUrl.mockReturnValue('mnemo://link?code=ABCD-2345');
  mocks.clearInitialUrl.mockImplementation(() => { mocks.linkingUrl.mockReturnValue(null); });
  mocks.nonce.mockReturnValue(ATTEMPT);
  mocks.signIn.mockResolvedValue({ data: { url: 'https://auth.example/authorize' }, error: null });
  mocks.signInWithPassword.mockResolvedValue({ error: null });
  mocks.signOut.mockResolvedValue({ error: null });
  mocks.openBrowser.mockResolvedValue({ type: 'dismiss' });
  mocks.exchange.mockResolvedValue({ error: null });
});

afterEach(() => vi.useRealTimers());

describe('Google OAuth callbacks', () => {
  it('ignores a cold callback with no stored attempt and leaves the link code alone', async () => {
    const auth = await import('./authActions');
    mocks.storage.set(LINK_KEY, 'saved link');
    await auth.handleOAuthCallback(CALLBACK);
    expect(await auth.takeOAuthLinkCode(ATTEMPT)).toBeNull();
    expect(mocks.exchange).not.toHaveBeenCalled();
    expect(mocks.storage.get(LINK_KEY)).toBe('saved link');
  });

  it('ignores callbacks with a missing or wrong nonce during a sign-in', async () => {
    const auth = await import('./authActions');
    mocks.openBrowser.mockResolvedValue({ type: 'success', url: 'mnemo://auth-callback?attempt=wrong&code=unsolicited' });
    await auth.signInWithGoogle();
    await auth.handleOAuthCallback('mnemo://auth-callback?error=access_denied');
    expect(mocks.exchange).not.toHaveBeenCalled();
    expect(auth.getOAuthError()).toBeNull();
    expect(mocks.storage.has(ATTEMPT_KEY)).toBe(true);
    expect(mocks.storage.has(LINK_KEY)).toBe(true);

    await auth.handleOAuthCallback(CALLBACK);
    expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith('provider-code');
    expect(await auth.takeOAuthLinkCode('wrong')).toBeNull();
    expect(await auth.takeOAuthLinkCode(ATTEMPT)).toBe('ABCD-2345');
  });

  it('persists the callback attempt through a restart and consumes it once', async () => {
    const auth = await import('./authActions');
    await auth.signInWithGoogle();
    expect(mocks.signIn).toHaveBeenCalledWith({ provider: 'google', options: { redirectTo: REDIRECT, skipBrowserRedirect: true } });
    expect(mocks.openBrowser).toHaveBeenCalledWith('https://auth.example/authorize', REDIRECT);

    vi.resetModules();
    const restarted = await import('./authActions');
    await Promise.all([restarted.handleOAuthCallback(CALLBACK), restarted.handleOAuthCallback(CALLBACK)]);
    await restarted.handleOAuthCallback(CALLBACK);
    expect(mocks.exchange).toHaveBeenCalledTimes(1);
    expect(mocks.storage.has(ATTEMPT_KEY)).toBe(false);
    expect(await restarted.takeOAuthLinkCode(ATTEMPT)).toBe('ABCD-2345');
    expect(await restarted.takeOAuthLinkCode(ATTEMPT)).toBeNull();
  });

  it('keeps sign-in pending if Linking claims the callback before the browser returns', async () => {
    vi.useFakeTimers();
    const auth = await import('./authActions');
    const browser = Promise.withResolvers<{ type: 'success'; url: string }>();
    const exchange = Promise.withResolvers<{ error: null }>();
    mocks.openBrowser.mockReturnValue(browser.promise);
    mocks.exchange.mockReturnValue(exchange.promise);
    const signInFinished = vi.fn();
    const signIn = auth.signInWithGoogle().then(signInFinished);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.openBrowser).toHaveBeenCalledTimes(1);

    const delivery = auth.handleOAuthCallback(CALLBACK);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith('provider-code');
    browser.resolve({ type: 'success', url: CALLBACK });
    const repeatFinished = vi.fn();
    const repeat = auth.handleOAuthCallback(CALLBACK).then(repeatFinished);
    await vi.advanceTimersByTimeAsync(0);
    expect(signInFinished).not.toHaveBeenCalled();
    expect(repeatFinished).not.toHaveBeenCalled();

    exchange.resolve({ error: null });
    await Promise.all([delivery, repeat, signIn]);
    expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith('provider-code');
    expect(await auth.takeOAuthLinkCode(ATTEMPT)).toBe('ABCD-2345');
  });

  it('keeps a warm Android dismissal waiting for the Linking callback', async () => {
    const auth = await import('./authActions');
    await auth.signInWithGoogle();
    expect(mocks.exchange).not.toHaveBeenCalled();
    expect(mocks.storage.has(ATTEMPT_KEY)).toBe(true);
    expect(mocks.storage.has(LINK_KEY)).toBe(true);

    mocks.linkingUrl.mockReturnValue(CALLBACK);
    await auth.handleOAuthCallback(CALLBACK);
    expect(mocks.exchange).toHaveBeenCalledExactlyOnceWith('provider-code');
    expect(await auth.takeOAuthLinkCode(ATTEMPT)).toBe('ABCD-2345');
  });

  it('rejects expired attempts without exchanging or dropping the link', async () => {
    vi.useFakeTimers();
    const auth = await import('./authActions');
    await auth.signInWithGoogle();
    vi.advanceTimersByTime(10 * 60_000);

    await auth.handleOAuthCallback(CALLBACK);
    expect(mocks.exchange).not.toHaveBeenCalled();
    expect(mocks.storage.has(ATTEMPT_KEY)).toBe(false);
    expect(mocks.storage.has(LINK_KEY)).toBe(true);
  });

  it.each([{ skew: 1000, accepted: true }, { skew: 1001, accepted: false }])(
    'bounds the expiry after a $skew ms backward clock change',
    async ({ skew, accepted }) => {
      vi.useFakeTimers();
      const auth = await import('./authActions');
      await auth.signInWithGoogle();
      vi.setSystemTime(Date.now() - skew);

      await auth.handleOAuthCallback(CALLBACK);
      expect(mocks.exchange).toHaveBeenCalledTimes(accepted ? 1 : 0);
      expect(mocks.storage.has(ATTEMPT_KEY)).toBe(false);
    },
  );

  it('clears the attempt and link on explicit browser cancellation', async () => {
    const auth = await import('./authActions');
    mocks.openBrowser.mockResolvedValue({ type: 'cancel' });
    await auth.signInWithGoogle();
    await auth.handleOAuthCallback(CALLBACK);
    expect(mocks.storage.size).toBe(0);
    expect(mocks.linkingUrl()).toBeNull();
    expect(mocks.exchange).not.toHaveBeenCalled();
  });

  it('replaces a dismissed attempt on the next Google sign-in', async () => {
    const auth = await import('./authActions');
    await auth.signInWithGoogle();
    mocks.nonce.mockReturnValue('9fe22be2-054a-4822-a860-c50af507fbe9');
    await auth.signInWithGoogle();
    await auth.handleOAuthCallback(CALLBACK);

    expect(mocks.exchange).not.toHaveBeenCalled();
    expect(mocks.storage.has(ATTEMPT_KEY)).toBe(true);
    expect(mocks.storage.has(LINK_KEY)).toBe(true);
  });

  it.each(['setup', 'browser'])('clears the attempt and link on a %s failure', async (step) => {
    const auth = await import('./authActions');
    const error = new Error('Sign-in unavailable');
    if (step === 'setup') mocks.signIn.mockResolvedValue({ data: null, error });
    else mocks.openBrowser.mockRejectedValue(error);

    await expect(auth.signInWithGoogle()).rejects.toThrow(error.message);
    expect(mocks.storage.size).toBe(0);
  });

  it.each(['provider', 'exchange'])('notifies current subscribers of a %s error', async (step) => {
    const auth = await import('./authActions');
    const listener = vi.fn(() => auth.getOAuthError());
    const unsubscribe = auth.subscribeOAuthError(listener);
    await auth.signInWithGoogle();

    mocks.exchange.mockResolvedValue({ error: { message: 'invalid_grant' } });
    await auth.handleOAuthCallback(step === 'provider' ? `${REDIRECT}&error=access_denied` : CALLBACK);
    const message = step === 'provider' ? 'access_denied' : 'invalid_grant';
    expect(listener).toHaveReturnedWith(message);
    expect(auth.getOAuthError()).toBe(message);
    expect(mocks.storage.size).toBe(0);
    if (step === 'provider') expect(mocks.exchange).not.toHaveBeenCalled();

    unsubscribe();
    auth.clearOAuthError();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('keeps the link at timeout and clears the reported error after a late success', async () => {
    vi.useFakeTimers();
    const auth = await import('./authActions');
    await auth.signInWithGoogle();
    const listener = vi.fn(() => auth.getOAuthError());
    auth.subscribeOAuthError(listener);
    const { promise, resolve } = Promise.withResolvers<{ error: null }>();
    mocks.exchange.mockReturnValue(promise);
    const callback = auth.handleOAuthCallback(CALLBACK);

    await vi.advanceTimersByTimeAsync(15_000);
    await callback;
    expect(listener).toHaveReturnedWith('Sign-in took too long. Try again.');
    expect(mocks.storage.has(ATTEMPT_KEY)).toBe(false);
    expect(mocks.storage.has(LINK_KEY)).toBe(true);

    const destination = auth.takeOAuthLinkCode(ATTEMPT);
    resolve({ error: null });
    expect(await destination).toBe('ABCD-2345');
    expect(listener).toHaveLastReturnedWith(null);
  });

  it('clears the link and reports the real error if an exchange fails after timeout', async () => {
    vi.useFakeTimers();
    const auth = await import('./authActions');
    await auth.signInWithGoogle();
    const listener = vi.fn(() => auth.getOAuthError());
    auth.subscribeOAuthError(listener);
    const exchange = Promise.withResolvers<{ error: { message: string } }>();
    mocks.exchange.mockReturnValue(exchange.promise);
    const callback = auth.handleOAuthCallback(CALLBACK);

    await vi.advanceTimersByTimeAsync(15_000);
    await callback;
    expect(listener).toHaveLastReturnedWith('Sign-in took too long. Try again.');
    expect(mocks.storage.has(LINK_KEY)).toBe(true);

    exchange.resolve({ error: { message: 'invalid_grant' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).toHaveLastReturnedWith('invalid_grant');
    expect(mocks.storage.has(LINK_KEY)).toBe(false);
    expect(await auth.takeOAuthLinkCode(ATTEMPT)).toBeNull();
  });

  it('ignores a late failure after the signed-out cleanup invalidates the callback', async () => {
    vi.useFakeTimers();
    const auth = await import('./authActions');
    await auth.signInWithGoogle();
    const exchange = Promise.withResolvers<{ error: { message: string } }>();
    mocks.exchange.mockReturnValue(exchange.promise);
    const callback = auth.handleOAuthCallback(CALLBACK);
    await vi.advanceTimersByTimeAsync(15_000);
    await callback;

    await auth.clearPendingAuth();
    expect(mocks.storage.size).toBe(0);
    exchange.resolve({ error: { message: 'invalid_grant' } });
    await vi.advanceTimersByTimeAsync(0);
    expect(auth.getOAuthError()).toBeNull();
  });
});

describe('Matro link cleanup', () => {
  it.each(['sign-out', 'email sign-in', 'link consumption', 'link cancellation'])(
    'prevents reuse of the initial link after %s',
    async (action) => {
      const auth = await import('./authActions');
      const { forgetLinkCode } = await import('./linkReturn');
      await auth.signInWithGoogle();

      if (action === 'sign-out') await auth.signOut();
      else if (action === 'email sign-in') await auth.signInWithEmail('test@example.com', 'password');
      else if (action === 'link cancellation') await forgetLinkCode();
      else {
        await auth.handleOAuthCallback(CALLBACK);
        expect(await auth.takeOAuthLinkCode(ATTEMPT)).toBe('ABCD-2345');
      }

      expect(mocks.linkingUrl()).toBeNull();
      const nextAttempt = '9fe22be2-054a-4822-a860-c50af507fbe9';
      mocks.nonce.mockReturnValue(nextAttempt);
      await auth.signInWithGoogle();
      await auth.handleOAuthCallback(`mnemo://auth-callback?attempt=${nextAttempt}&code=next-code`);
      expect(await auth.takeOAuthLinkCode(nextAttempt)).toBeNull();
    },
  );

  it('ignores the discarded URL when the platform leaves it cached', async () => {
    const auth = await import('./authActions');
    mocks.clearInitialUrl.mockImplementation(() => {});
    await auth.signOut();
    await auth.signInWithGoogle();
    expect(mocks.storage.has(LINK_KEY)).toBe(false);

    mocks.linkingUrl.mockReturnValue('mnemo://link?code=ABCD-5678');
    await auth.signInWithGoogle();
    expect(mocks.storage.has(LINK_KEY)).toBe(true);
  });
});
