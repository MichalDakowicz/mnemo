import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  storage: new Map<string, string>(),
  nonce: vi.fn(),
  signIn: vi.fn(),
  openBrowser: vi.fn(),
  exchange: vi.fn(),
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
  getLinkingURL: () => 'mnemo://link?code=ABCD-2345',
}));
vi.mock('expo-modules-core', () => ({ uuid: { v4: mocks.nonce } }));
vi.mock('expo-web-browser', () => ({
  maybeCompleteAuthSession: vi.fn(),
  openAuthSessionAsync: mocks.openBrowser,
}));
vi.mock('@/lib/supabase', () => ({
  supabase: { auth: { signInWithOAuth: mocks.signIn, exchangeCodeForSession: mocks.exchange } },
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
  mocks.nonce.mockReturnValue(ATTEMPT);
  mocks.signIn.mockResolvedValue({ data: { url: 'https://auth.example/authorize' }, error: null });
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

  it('exchanges once when the browser result and Linking both deliver a valid callback', async () => {
    const auth = await import('./authActions');
    let delivery: Promise<void> | undefined;
    mocks.openBrowser.mockImplementation(async () => {
      delivery = auth.handleOAuthCallback(CALLBACK);
      return { type: 'success', url: CALLBACK };
    });

    await auth.signInWithGoogle();
    await delivery;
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

  it('clears the attempt and link on explicit browser cancellation', async () => {
    const auth = await import('./authActions');
    mocks.openBrowser.mockResolvedValue({ type: 'cancel' });
    await auth.signInWithGoogle();
    await auth.handleOAuthCallback(CALLBACK);
    expect(mocks.storage.size).toBe(0);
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
});
