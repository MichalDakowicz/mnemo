import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';

import { oauthCodeFromUrl } from '@/lib/deepLink';
import { createOAuthExchanger } from '@/lib/oauthExchange';
import { supabase } from '@/lib/supabase';

import { forgetLinkCode, rememberLinkCode } from './linkReturn';

WebBrowser.maybeCompleteAuthSession();

const exchanger = createOAuthExchanger({
  exchange: (code) => supabase.auth.exchangeCodeForSession(code),
  onFailure: forgetLinkCode,
});

// Set while a Google sign-in this app started may still come back: a mnemo://auth-callback
// that arrives otherwise came from another app and is ignored (useOAuthCallback).
let googlePendingUntil = 0;
// The failure of a callback handled before the sign-in screen was showing, shown there once.
let oauthError: string | null = null;

export const isGoogleSignInPending = () => Date.now() < googlePendingUntil;
export const rememberOAuthError = (message: string) => {
  oauthError = message;
};
export const takeOAuthError = () => {
  const message = oauthError;
  oauthError = null;
  return message;
};

export async function exchangeOAuthCode(code: string) {
  const result = await exchanger.exchange(code);
  if (result.ok) googlePendingUntil = 0;
  return result;
}
export const isOAuthExchangeInFlight = exchanger.isInFlight;
export const waitForOAuthExchange = exchanger.waitForInFlight;
export const consumeOAuthSuccess = exchanger.consumeSuccess;
export const clearOAuthSuccess = exchanger.clearSuccess;

/**
 * Google OAuth against Mnemo's Supabase project, in the system browser. Returns to
 * `mnemo://auth-callback` (add it to Supabase's redirect allowlist) with a PKCE code.
 */
export async function signInWithGoogle() {
  clearOAuthSuccess();
  googlePendingUntil = Date.now() + 10 * 60_000;
  await rememberLinkCode();
  const redirectTo = Linking.createURL('auth-callback');
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo, skipBrowserRedirect: true },
  });
  if (error) {
    await forgetLinkCode();
    throw error;
  }
  let result: WebBrowser.WebBrowserAuthSessionResult;
  try {
    result = await WebBrowser.openAuthSessionAsync(data.url, redirectTo);
  } catch (err) {
    await forgetLinkCode();
    throw err;
  }
  if (result.type !== 'success') {
    await forgetLinkCode();
    return;
  }
  const code = oauthCodeFromUrl(result.url);
  if (!code) {
    await forgetLinkCode();
    throw new Error('Google sign-in did not return a code');
  }
  const res = await exchangeOAuthCode(code);
  if (!res.ok) throw res.error;
}

export async function signInWithEmail(email: string, password: string) {
  clearOAuthSuccess();
  googlePendingUntil = 0;
  await forgetLinkCode(); // email sign-in stays on the same screen; nothing to carry over
  const { error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw error;
}

/** Ends this device's session only; other devices stay signed in. */
export async function signOut() {
  clearOAuthSuccess();
  googlePendingUntil = 0;
  await forgetLinkCode();
  const { error } = await supabase.auth.signOut({ scope: 'local' });
  if (error) throw error;
}
