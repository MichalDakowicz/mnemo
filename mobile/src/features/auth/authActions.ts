import * as Linking from 'expo-linking';
import { uuid } from 'expo-modules-core';
import * as WebBrowser from 'expo-web-browser';

import { parseAuthCallbackUrl } from '@/lib/deepLink';
import { createOAuthExchanger } from '@/lib/oauthExchange';
import { supabase } from '@/lib/supabase';

import { forgetLinkCode, rememberLinkCode, takeLinkCode } from './linkReturn';
import { claimOAuthAttempt, clearOAuthAttempt, rememberOAuthAttempt } from './oauthAttempt';

WebBrowser.maybeCompleteAuthSession();

let oauthError: string | null = null;
const errorListeners = new Set<() => void>();

function setOAuthError(message: string | null) {
  if (oauthError === message) return;
  oauthError = message;
  for (const listener of errorListeners) listener();
}

export const clearOAuthError = () => setOAuthError(null);
export const getOAuthError = () => oauthError;
export function subscribeOAuthError(listener: () => void) {
  errorListeners.add(listener);
  return () => { errorListeners.delete(listener); };
}

const exchanger = createOAuthExchanger({
  exchange: async (code) => {
    const result = await supabase.auth.exchangeCodeForSession(code);
    if (!result.error) clearOAuthError();
    return result;
  },
});

let callbackAttempt: string | null = null;
let generation = 0;

async function resetOAuth() {
  generation++;
  callbackAttempt = null;
  exchanger.clearSuccess();
  clearOAuthError();
  await clearOAuthAttempt();
}

/** Both Linking and the browser result must claim the nonce before touching PKCE or the link code. */
export async function handleOAuthCallback(url: string | null) {
  const callback = parseAuthCallbackUrl(url);
  const attempt = callback?.attempt;
  if (!attempt) return;
  const startedIn = generation;
  const claimed = await claimOAuthAttempt(attempt).catch(() => false);
  if (!claimed || generation !== startedIn) return;
  callbackAttempt = attempt;

  if (callback.error || !callback.code) {
    await forgetLinkCode(attempt);
    if (callbackAttempt === attempt) setOAuthError(callback.error ?? 'Google sign-in did not return a code');
    return;
  }

  const result = await exchanger.exchange(callback.code);
  if (result.ok || callbackAttempt !== attempt) return;
  if (!result.timedOut) await forgetLinkCode(attempt);
  if (callbackAttempt === attempt) setOAuthError(result.error.message);
}

export async function takeOAuthLinkCode(attempt: string | undefined) {
  if (!attempt || attempt !== callbackAttempt) return null;
  await exchanger.waitForInFlight();
  if (attempt !== callbackAttempt || !exchanger.consumeSuccess()) return null;
  callbackAttempt = null;
  return takeLinkCode(attempt);
}

/** Google OAuth against Mnemo's Supabase project in the system browser. */
export async function signInWithGoogle() {
  await resetOAuth();
  const attempt = uuid.v4();
  let result: WebBrowser.WebBrowserAuthSessionResult;
  try {
    await rememberLinkCode(attempt);
    await rememberOAuthAttempt(attempt);
    // GoTrue's mobile redirect allow-list must accept this query (e.g. mnemo://auth-callback\?attempt=*).
    const redirectTo = Linking.createURL('auth-callback', { queryParams: { attempt } });
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo, skipBrowserRedirect: true },
    });
    if (error) throw error;
    result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
  } catch (error) {
    await clearOAuthAttempt(attempt).catch(() => {});
    await forgetLinkCode(attempt);
    throw error;
  }

  if (result.type === 'success') {
    await handleOAuthCallback(result.url);
  } else if (result.type !== 'dismiss') {
    await clearOAuthAttempt(attempt);
    await forgetLinkCode(attempt);
  }
  // Android can report dismiss before Linking delivers the callback. Keep both records until then.
}

export async function signInWithEmail(email: string, password: string) {
  await resetOAuth();
  await forgetLinkCode(); // email sign-in stays on the same screen; nothing to carry over
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

/** Ends this device's session only; other devices stay signed in. */
export async function signOut() {
  await resetOAuth();
  await forgetLinkCode();
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
}
